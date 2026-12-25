import { access, lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  atomicRenameWithRetry,
  defaultTrashDir,
  isOwnedByCurrentUser,
  isWindows,
  moveToSystemTrash,
} from './platform/index.js';

export const DEFAULT_REPORTS_KEEP_VERSIONS = 3;
export const DEFAULT_QUOTA_REJECTED_MAX_FILES = 10;
export const DEFAULT_QUOTA_REJECTED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * 第三方界面汉化退役后已失效的缓存/备份文件（绝不触碰用户个人 `词典/` 目录），
 * 启动维护时安全移入系统废纸篓/回收站，永不硬删。
 */
export const RETIRED_LOCALIZATION_FILES = Object.freeze([
  'last-valid-dictionary.json',
  'native-language-backup.plist',
] as const);

interface FileEntryMeta {
  name: string;
  path: string;
  mtimeMs: number;
}

async function listRegularJsonFiles(dir: string, matcher: (name: string) => boolean): Promise<FileEntryMeta[]> {
  try {
    const dirSt = await lstat(dir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || !isOwnedByCurrentUser(dirSt)) {
      return [];
    }
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries: FileEntryMeta[] = [];
  for (const name of names) {
    if (!matcher(name)) continue;
    const fullPath = join(dir, name);
    try {
      const st = await lstat(fullPath);
      if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) continue;
      entries.push({ name, path: fullPath, mtimeMs: st.mtimeMs });
    } catch {
      // ignore disappeared file
    }
  }
  return entries;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split('.').map(n => Number(n));
  const pb = b.split('.').map(n => Number(n));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const vb = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (vb !== va) return vb - va;
  }
  return b.localeCompare(a);
}

function extractVersionToken(name: string, prefix: string): string {
  if (!name.startsWith(prefix) || !name.endsWith('.json')) return '';
  return name.slice(prefix.length, -5);
}

async function pruneVersionedPrefix(
  reportsDir: string,
  prefix: string,
  keepCount: number,
  protectedVersion?: string
): Promise<number> {
  const entries = await listRegularJsonFiles(reportsDir, n => n.startsWith(prefix) && n.endsWith('.json'));
  if (entries.length <= keepCount) return 0;

  entries.sort((a, b) => {
    const va = extractVersionToken(a.name, prefix);
    const vb = extractVersionToken(b.name, prefix);
    if (protectedVersion) {
      const aProt = va === protectedVersion ? 1 : 0;
      const bProt = vb === protectedVersion ? 1 : 0;
      if (aProt !== bProt) return bProt - aProt;
    }
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return compareSemverDesc(va, vb);
  });

  let removed = 0;
  for (const obsolete of entries.slice(keepCount)) {
    try {
      await unlink(obsolete.path);
      removed += 1;
    } catch {
      // ignore concurrent unlink / permission errors
    }
  }
  return removed;
}

/**
 * Keeps only the most recent `keepVersions` auto-generated `ui-strings-<ver>.json` and
 * `pending-<ver>.json` reports (always protecting `currentVersion` when supplied).
 * Manual/offline reports (e.g. coverage.json) are left untouched.
 */
export async function pruneReportsDirectory(
  reportsDir: string,
  options?: { keepVersions?: number; currentVersion?: string }
): Promise<{ removedUiStrings: number; removedPending: number }> {
  const keep = Math.max(1, Math.floor(options?.keepVersions ?? DEFAULT_REPORTS_KEEP_VERSIONS));
  const currentVersion = typeof options?.currentVersion === 'string' && options.currentVersion.trim()
    ? options.currentVersion.trim()
    : undefined;
  const removedUiStrings = await pruneVersionedPrefix(reportsDir, 'ui-strings-', keep, currentVersion);
  const removedPending = await pruneVersionedPrefix(reportsDir, 'pending-', keep, currentVersion);
  return { removedUiStrings, removedPending };
}

/**
 * Enforces both age TTL (`maxAgeMs`, default 14d) and file count cap (`maxFiles`, default 10)
 * on `quota-rejected/` diagnostic snapshots.
 */
export async function pruneQuotaRejectedDirectory(
  rejectedDir: string,
  options?: { maxFiles?: number; maxAgeMs?: number; nowMs?: number }
): Promise<{ removedExpired: number; removedOverflow: number }> {
  const maxFiles = Math.max(0, Math.floor(options?.maxFiles ?? DEFAULT_QUOTA_REJECTED_MAX_FILES));
  const maxAgeMs = Math.max(0, Math.floor(options?.maxAgeMs ?? DEFAULT_QUOTA_REJECTED_MAX_AGE_MS));
  const nowMs = options?.nowMs ?? Date.now();
  const entries = await listRegularJsonFiles(rejectedDir, n => n.endsWith('.json'));
  if (entries.length === 0) return { removedExpired: 0, removedOverflow: 0 };

  const cutoffMs = nowMs - maxAgeMs;
  const survivors: FileEntryMeta[] = [];
  let removedExpired = 0;
  for (const entry of entries) {
    if (maxAgeMs > 0 && entry.mtimeMs < cutoffMs) {
      try {
        await unlink(entry.path);
        removedExpired += 1;
      } catch {
        // ignore transient unlink error
      }
    } else {
      survivors.push(entry);
    }
  }

  let removedOverflow = 0;
  if (survivors.length > maxFiles) {
    survivors.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    for (const overflow of survivors.slice(maxFiles)) {
      try {
        await unlink(overflow.path);
        removedOverflow += 1;
      } catch {
        // ignore transient unlink error
      }
    }
  }
  return { removedExpired, removedOverflow };
}

async function resolveUniqueTrashDest(trashDir: string, fileName: string, nowMs: number): Promise<string> {
  const base = join(trashDir, fileName);
  try {
    await access(base);
  } catch {
    return base;
  }
  const dotIdx = fileName.lastIndexOf('.');
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : '';
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  for (let i = 0; i < 100; i++) {
    const suffix = i === 0 ? stamp : `${stamp}-${i}`;
    const candidate = join(trashDir, `${stem}.${suffix}${ext}`);
    try {
      await access(candidate);
    } catch {
      return candidate;
    }
  }
  return join(trashDir, `${stem}.${nowMs}-${Math.random().toString(36).slice(2, 8)}${ext}`);
}

/**
 * 将第三方汉化退役后已失效的缓存/备份文件安全移入系统废纸篓/回收站（绝不硬删，且保留个人 `词典/` 目录）。
 */
export async function trashRetiredLocalizationFiles(
  stateDir: string,
  options?: {
    nowMs?: number;
    trashDir?: string;
    moveToSystemTrashFn?: (paths: string[]) => Promise<{ moved: string[] }>;
    platform?: NodeJS.Platform;
  }
): Promise<{ trashedFiles: string[] }> {
  const candidates: Array<{ name: string; fullPath: string }> = [];
  for (const name of RETIRED_LOCALIZATION_FILES) {
    const fullPath = join(stateDir, name);
    try {
      const st = await lstat(fullPath);
      if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) continue;
      candidates.push({ name, fullPath });
    } catch {
      // file does not exist or cannot be stat'd
    }
  }
  if (candidates.length === 0) return { trashedFiles: [] };

  const platform = options?.platform ?? process.platform;
  const nowMs = options?.nowMs ?? Date.now();
  const trashedFiles: string[] = [];

  if (options?.moveToSystemTrashFn || (platform === 'win32' && !options?.trashDir && isWindows())) {
    const mover = options?.moveToSystemTrashFn ?? moveToSystemTrash;
    try {
      const result = await mover(candidates.map(c => c.fullPath));
      if (Array.isArray(result?.moved) && result.moved.length > 0) {
        const movedSet = new Set(result.moved);
        for (const c of candidates) {
          if (movedSet.has(c.fullPath)) trashedFiles.push(c.name);
        }
      }
    } catch {
      // 系统回收站不可用时跳过，严禁硬删
    }
    return { trashedFiles };
  }

  const trashDir = options?.trashDir ?? (platform === 'darwin' ? defaultTrashDir() : '');
  if (!trashDir) return { trashedFiles: [] };
  try {
    const trashSt = await lstat(trashDir);
    if (!trashSt.isDirectory() || trashSt.isSymbolicLink() || !isOwnedByCurrentUser(trashSt)) {
      return { trashedFiles: [] };
    }
  } catch {
    return { trashedFiles: [] };
  }

  for (const c of candidates) {
    try {
      const dest = await resolveUniqueTrashDest(trashDir, c.name, nowMs);
      await atomicRenameWithRetry(c.fullPath, dest);
      trashedFiles.push(c.name);
    } catch {
      // 废纸篓不可写入或跨卷失败时保留原文件，严禁硬删
    }
  }
  return { trashedFiles };
}

export async function runStateDirRetentionMaintenance(
  stateDir: string,
  options?: {
    currentVersion?: string;
    nowMs?: number;
    trashDir?: string;
    moveToSystemTrashFn?: (paths: string[]) => Promise<{ moved: string[] }>;
  }
): Promise<{
  removedUiStrings: number;
  removedPending: number;
  removedQuotaRejected: number;
  trashedRetiredFiles: number;
}> {
  const rep = await pruneReportsDirectory(join(stateDir, 'reports'), {
    currentVersion: options?.currentVersion,
  });
  const qr = await pruneQuotaRejectedDirectory(join(stateDir, 'quota-rejected'), {
    nowMs: options?.nowMs,
  });
  const retired = await trashRetiredLocalizationFiles(stateDir, {
    nowMs: options?.nowMs,
    trashDir: options?.trashDir,
    moveToSystemTrashFn: options?.moveToSystemTrashFn,
  });
  return {
    removedUiStrings: rep.removedUiStrings,
    removedPending: rep.removedPending,
    removedQuotaRejected: qr.removedExpired + qr.removedOverflow,
    trashedRetiredFiles: retired.trashedFiles.length,
  };
}
