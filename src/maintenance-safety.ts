import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { JournalMove, MaintenanceManifest } from './maintenance-journal.js';
import {
  BROWSER_PROFILE_SAFE_SUBDIRS,
  BROWSER_TOP_SAFE_SUBDIRS,
  CACHE_NAMES,
  EXTENDED_CACHE_NAMES,
  PARTITION_SAFE_SUBDIRS,
  STATEFUL_CACHE_NAMES,
  UUID_REGEX,
  hasAntigravityCommand,
  hasBrowserProfileCommand,
  isStrictSubpath,
  normalizeProcessProbeState,
  probeAntigravityRunning,
  probeBrowserProfileRunning,
  readProcessCommands,
  type CacheMaintenanceOptions,
  type ProcessProbeState,
} from './maintenance-catalog.js';
import { bt } from './i18n.js';
import { pathsEqual } from './platform/index.js';
import { SQLITE_SIDECAR_SUFFIXES } from './maintenance-discovery.js';

export const FORBIDDEN_MAINTENANCE_SEGMENTS_LOWER = new Set([
  'user',
  'cookies',
  'local storage',
  'session storage',
  'webstorage',
  'network persistent state',
  'conversation_summaries.db',
  'state.vscdb',
]);

export interface ManifestSidecarRef {
  suffix: string;
  from: string;
  to: string;
}

export interface ManifestMovedRecord {
  entryName?: unknown;
  from?: unknown;
  to?: unknown;
  kind?: unknown;
  isSqliteTarget?: unknown;
  sidecars?: unknown;
}

const SQLITE_FILE_EXT_RE = /\.(?:db|sqlite|sqlite3|vscdb)$/i;

/**
 * 清理与恢复共享的数据库侧文件资格判定：
 * - 普通目录永远返回 false（绝不触碰相邻同名 -wal/-shm/-journal）；
 * - 仅对文件目标且属于数据库/单根文件或清单已合法记录侧文件时返回 true。
 */
export function isSqliteSidecarTarget(
  entryKind: 'file' | 'directory',
  options?: {
    explicitFlag?: unknown;
    isUsageDb?: boolean;
    isSingleLegacyRoot?: boolean;
    filePath?: string;
    hasRecordedSidecars?: boolean;
  },
): boolean {
  if (entryKind !== 'file') return false;
  if (typeof options?.explicitFlag === 'boolean') return options.explicitFlag;
  if (options?.hasRecordedSidecars) return true;
  if (options?.isUsageDb) return true;
  if (options?.isSingleLegacyRoot) return true;
  if (typeof options?.filePath === 'string' && SQLITE_FILE_EXT_RE.test(options.filePath)) return true;
  return false;
}

export function hasForbiddenRelativeSegment(ownerRoot: string, candidatePath: string): boolean {
  const rel = relative(resolve(ownerRoot), resolve(candidatePath));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    return true;
  }
  return rel.split(/[\\/]+/).some(seg => FORBIDDEN_MAINTENANCE_SEGMENTS_LOWER.has(seg.toLowerCase()));
}

const SINGLE_PROFILE_ENTRY_SET = new Set<string>([
  ...CACHE_NAMES,
  ...EXTENDED_CACHE_NAMES,
  ...STATEFUL_CACHE_NAMES,
]);
const PARTITION_SAFE_SUBDIR_SET = new Set<string>(PARTITION_SAFE_SUBDIRS);
const BROWSER_TOP_SAFE_SUBDIR_SET = new Set<string>(BROWSER_TOP_SAFE_SUBDIRS);
const BROWSER_PROFILE_SAFE_SUBDIR_SET = new Set<string>(
  BROWSER_PROFILE_SAFE_SUBDIRS.map(sub => sub.replaceAll('\\', '/')),
);
const TASK_STEP_REL_SET = new Set<string>([
  '.system_generated/tasks',
  '.system_generated/steps',
  'scratch',
]);
const VERBOSE_TRANSCRIPT_REL_SET = new Set<string>([
  '.system_generated/logs/chunks',
  '.system_generated/logs/transcript_full.jsonl',
]);

function isAllowedBrowserProfileDirName(name: string): boolean {
  return (
    name === 'Default' ||
    name === 'Guest Profile' ||
    name === 'System Profile' ||
    /^Profile \d+$/.test(name)
  );
}

/**
 * Exact relative-path allowlist per logical `entryName` (defense-in-depth beyond the forbidden-segment denylist).
 * Prevents forged Schema v2 manifests from targeting sensitive files such as `Local State` or main conversation DBs
 * under an unrelated `entryName`.
 */
export function isAllowedMaintenanceEntryPath(
  entryName: string,
  ownerRoot: string,
  candidatePath: string,
  roots: { profile: string; agentDir?: string },
): boolean {
  if (!entryName || hasForbiddenRelativeSegment(ownerRoot, candidatePath)) {
    return false;
  }
  const resolvedOwner = resolve(ownerRoot);
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(resolvedOwner, resolvedCandidate);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    return false;
  }
  const segments = rel.split(/[\\/]+/);
  if (segments.length === 0 || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    return false;
  }

  const isProfileRoot = pathsEqual(resolvedOwner, resolve(roots.profile));
  const isAgentRoot = Boolean(roots.agentDir && pathsEqual(resolvedOwner, resolve(roots.agentDir)));

  if (SINGLE_PROFILE_ENTRY_SET.has(entryName)) {
    return isProfileRoot && segments.length === 1 && segments[0] === entryName;
  }
  if (entryName === 'PartitionsCache') {
    return (
      isProfileRoot &&
      segments.length === 3 &&
      segments[0] === 'Partitions' &&
      Boolean(segments[1]) &&
      PARTITION_SAFE_SUBDIR_SET.has(segments[2]!)
    );
  }
  if (entryName === 'AgentBrowserCache') {
    if (!isAgentRoot || segments[0] !== 'browser_profile') return false;
    if (segments.length === 2) {
      return BROWSER_TOP_SAFE_SUBDIR_SET.has(segments[1]!);
    }
    if (segments.length === 3 || segments.length === 4) {
      return (
        isAllowedBrowserProfileDirName(segments[1]!) &&
        BROWSER_PROFILE_SAFE_SUBDIR_SET.has(segments.slice(2).join('/'))
      );
    }
    return false;
  }
  if (entryName === 'OrphanAgentData') {
    if (!isAgentRoot) return false;
    if (segments.length === 2 && segments[0] === 'crashes') {
      return Boolean(segments[1]);
    }
    if (segments.length === 3 && segments[0] === 'brain' && segments[1] === 'tempmediaStorage') {
      return Boolean(segments[2]);
    }
    if (segments.length === 3 && segments[0] === 'brain' && UUID_REGEX.test(segments[1]!) && segments[2] === '.tempmediaStorage') {
      return true;
    }
    return false;
  }
  if (entryName === 'AgentTaskStepLogs') {
    return (
      isAgentRoot &&
      segments.length >= 3 &&
      segments[0] === 'brain' &&
      UUID_REGEX.test(segments[1]!) &&
      TASK_STEP_REL_SET.has(segments.slice(2).join('/'))
    );
  }
  if (entryName === 'AgentVerboseTranscripts') {
    return (
      isAgentRoot &&
      segments.length >= 4 &&
      segments[0] === 'brain' &&
      UUID_REGEX.test(segments[1]!) &&
      VERBOSE_TRANSCRIPT_REL_SET.has(segments.slice(2).join('/'))
    );
  }
  if (entryName === 'AgentSubagentDatabases') {
    return (
      isAgentRoot &&
      segments.length === 2 &&
      segments[0] === 'conversations' &&
      segments[1]!.toLowerCase().endsWith('.db') &&
      UUID_REGEX.test(segments[1]!.slice(0, -3))
    );
  }
  return false;
}

export function isTrashPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

export function formatClearedBytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

export async function assertSafeDirectoryChain(
  rootDir: string,
  targetPath: string,
  options: { allowMissing?: boolean; boundaryError: string; rootError: string; segmentError: string }
): Promise<void> {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (!isStrictSubpath(resolvedRoot, resolvedTarget)) {
    throw Error(options.boundaryError);
  }
  const rootStat = await lstat(resolvedRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw Error(options.rootError);
  }
  let cursor = resolvedRoot;
  for (const seg of relative(resolvedRoot, dirname(resolvedTarget)).split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const st = options.allowMissing
      ? await lstat(cursor).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; })
      : await lstat(cursor);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw Error(options.segmentError);
    }
  }
}

export async function ensureSafeAncestors(rootDir: string, targetPath: string): Promise<void> {
  await assertSafeDirectoryChain(rootDir, targetPath, {
    allowMissing: false,
    boundaryError: bt('maintenance.err.out_of_bounds_skipped'),
    rootError: bt('maintenance.err.path_link_skipped'),
    segmentError: bt('maintenance.err.symlink_skipped'),
  });
}

export function extractExpectedSidecars(
  manifest: MaintenanceManifest,
  movedItem: ManifestMovedRecord,
  options?: { strict?: boolean; expectedFrom?: string },
): ManifestSidecarRef[] {
  const strict = options?.strict === true;
  const toPath = typeof movedItem?.to === 'string' ? movedItem.to : '';
  const fromPath = typeof movedItem?.from === 'string' ? movedItem.from : '';
  const baseFromPath = options?.expectedFrom || fromPath;
  if (!toPath) return [];

  const isSidecarAligned = (suffix: string, scFrom: string, scTo: string): boolean => {
    if (!(SQLITE_SIDECAR_SUFFIXES as readonly string[]).includes(suffix)) return false;
    if (!pathsEqual(scTo, `${toPath}${suffix}`)) return false;
    if (!pathsEqual(dirname(scTo), dirname(toPath))) return false;
    if (baseFromPath) {
      if (!pathsEqual(scFrom, `${baseFromPath}${suffix}`)) return false;
      if (!pathsEqual(dirname(scFrom), dirname(baseFromPath))) return false;
    } else if (strict) {
      return false;
    }
    return true;
  };

  if (Array.isArray(movedItem.sidecars)) {
    const result: ManifestSidecarRef[] = [];
    const seenSuffix = new Set<string>();
    for (const raw of movedItem.sidecars) {
      const s = raw as Partial<ManifestSidecarRef> | null | undefined;
      const validShape = Boolean(
        s &&
        typeof s.suffix === 'string' &&
        typeof s.to === 'string' &&
        typeof s.from === 'string'
      );
      if (!validShape || !isSidecarAligned(s!.suffix!, s!.from!, s!.to!) || seenSuffix.has(s!.suffix!)) {
        if (strict) {
          throw Error(`SNAPSHOT_SIDECAR_PATH_MISMATCH: invalid sidecar entry for ${toPath}`);
        }
        continue;
      }
      seenSuffix.add(s!.suffix!);
      result.push({ suffix: s!.suffix!, from: s!.from!, to: s!.to! });
    }
    return result;
  }
  // Backward compatibility with legacy snapshots: inspect the original clear transaction moves.
  const clearEvidence = manifest?.clearEvidence as { moves?: unknown } | undefined;
  const sourceMoves = Array.isArray(clearEvidence?.moves)
    ? (clearEvidence.moves as JournalMove[])
    : (manifest?.transaction?.purpose === 'clear' && Array.isArray(manifest.transaction.moves)
        ? manifest.transaction.moves
        : null);
  if (sourceMoves) {
    const legacy: ManifestSidecarRef[] = [];
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const expectedTo = `${toPath}${suffix}`;
      const matched = sourceMoves.find((mv: JournalMove) => typeof mv?.to === 'string' && pathsEqual(mv.to, expectedTo));
      if (matched && typeof matched.from === 'string') {
        if (isSidecarAligned(suffix, matched.from, matched.to)) {
          legacy.push({ suffix, from: matched.from, to: matched.to });
        } else if (strict) {
          throw Error(`SNAPSHOT_SIDECAR_PATH_MISMATCH: legacy transaction sidecar mismatch for ${toPath}${suffix}`);
        }
      }
    }
    return legacy;
  }
  return [];
}

export async function hasAllExpectedSidecarsPresent(
  manifest: MaintenanceManifest,
  movedItem: ManifestMovedRecord,
): Promise<boolean> {
  const expectedSidecars = extractExpectedSidecars(manifest, movedItem);
  for (const sidecar of expectedSidecars) {
    const st = await lstat(sidecar.to).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
  }
  return true;
}

export async function collectSupersededFallbackSnapshots(
  fallbackRoot: string,
  currentSnapshotId: string,
  keepLocalSnapshots = 1,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(fallbackRoot);
  } catch {
    return [];
  }
  const discovered: Array<{ id: string; numericTs: number }> = [];
  for (const name of names) {
    const m = name.match(/^GravityBox-缓存-(\d+)$/);
    if (!m) continue;
    discovered.push({ id: name, numericTs: Number(m[1]) || 0 });
  }
  discovered.sort((a, b) => b.numericTs - a.numericTs || b.id.localeCompare(a.id));

  const maxKeep = Math.max(0, Math.min(8, Math.floor(keepLocalSnapshots)));
  let keptRestorable = 0;
  const superseded: string[] = [];

  for (const { id } of discovered) {
    const dir = resolve(join(fallbackRoot, id));
    if (!isStrictSubpath(fallbackRoot, dir)) continue;
    const st = await lstat(dir).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    try {
      const manifestRaw = await readFile(join(dir, '恢复清单.json'), 'utf8');
      const manifest = JSON.parse(manifestRaw) as MaintenanceManifest;
      const phase = manifest?.transaction?.phase;
      if (phase === 'prepared' || phase === 'recovery-required') {
        continue;
      }
      const rolledBack = phase === 'rolled-back' && manifest?.transaction?.purpose !== 'restore';
      const isRestorable = !rolledBack && !manifest?.interrupted && !manifest?.restoredAt;
      if (id === currentSnapshotId && maxKeep >= 1) {
        keptRestorable++;
        continue;
      }
      if (isRestorable && keptRestorable < maxKeep) {
        keptRestorable++;
        continue;
      }
      superseded.push(dir);
    } catch {
      // 无法解析清单的目录保持不动，避免误触异常现场
    }
  }
  return superseded;
}

export interface ProcessProbeHost {
  readonly useDefaultRunningProbe: boolean;
  readonly running: () => Promise<boolean | ProcessProbeState>;
  readonly options: CacheMaintenanceOptions;
  officialAgentDir(): string | undefined;
}

export async function probeHostStateForHost(host: ProcessProbeHost): Promise<ProcessProbeState> {
  if (host.useDefaultRunningProbe) {
    return await probeAntigravityRunning(host.options.appPath, host.options.processProbe ?? readProcessCommands);
  }
  try {
    return normalizeProcessProbeState(await host.running());
  } catch {
    return 'unknown';
  }
}

export async function probeBrowserStateForHost(host: ProcessProbeHost): Promise<ProcessProbeState> {
  if (host.options.browserRunning) {
    try {
      return normalizeProcessProbeState(await host.options.browserRunning());
    } catch {
      return 'unknown';
    }
  }
  const agentDir = host.officialAgentDir();
  if (!agentDir) return 'stopped';
  return await probeBrowserProfileRunning(join(agentDir, 'browser_profile'), host.options.processProbe ?? readProcessCommands);
}

export async function inspectProcessStateForHost(host: ProcessProbeHost): Promise<{
  hostState: ProcessProbeState;
  browserState: ProcessProbeState;
  running: boolean;
  browserBusy: boolean;
  processProbeUnknown: boolean;
}> {
  const agentDir = host.officialAgentDir();
  const browserProfileDir = agentDir ? join(agentDir, 'browser_profile') : '';
  if (!host.useDefaultRunningProbe || host.options.browserRunning) {
    const [hostState, browserState] = await Promise.all([
      probeHostStateForHost(host),
      probeBrowserStateForHost(host),
    ]);
    return {
      hostState,
      browserState,
      running: hostState === 'running',
      browserBusy: browserState === 'running',
      processProbeUnknown: hostState === 'unknown',
    };
  }
  let commands: string[] | null = null;
  try {
    commands = await (host.options.processProbe ?? readProcessCommands)();
  } catch {
    commands = null;
  }
  if (!commands) {
    return {
      hostState: 'unknown',
      browserState: browserProfileDir ? 'unknown' : 'stopped',
      running: false,
      browserBusy: false,
      processProbeUnknown: true,
    };
  }
  const hostState: ProcessProbeState = hasAntigravityCommand(commands, host.options.appPath) ? 'running' : 'stopped';
  const browserState: ProcessProbeState = browserProfileDir && hasBrowserProfileCommand(commands, browserProfileDir) ? 'running' : 'stopped';
  return {
    hostState,
    browserState,
    running: hostState === 'running',
    browserBusy: browserState === 'running',
    processProbeUnknown: false,
  };
}
