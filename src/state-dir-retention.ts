import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isOwnedByCurrentUser } from './platform/index.js';

export const DEFAULT_REPORTS_KEEP_VERSIONS = 3;
export const DEFAULT_QUOTA_REJECTED_MAX_FILES = 10;
export const DEFAULT_QUOTA_REJECTED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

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

export async function runStateDirRetentionMaintenance(
  stateDir: string,
  options?: { currentVersion?: string; nowMs?: number }
): Promise<{
  removedUiStrings: number;
  removedPending: number;
  removedQuotaRejected: number;
}> {
  const rep = await pruneReportsDirectory(join(stateDir, 'reports'), {
    currentVersion: options?.currentVersion,
  });
  const qr = await pruneQuotaRejectedDirectory(join(stateDir, 'quota-rejected'), {
    nowMs: options?.nowMs,
  });
  return {
    removedUiStrings: rep.removedUiStrings,
    removedPending: rep.removedPending,
    removedQuotaRejected: qr.removedExpired + qr.removedOverflow,
  };
}
