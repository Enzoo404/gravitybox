import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ALLOWED_DATA_DIRECTORY_NAMES } from '../application-target.js';

/**
 * Read-only `.pb` activity probe used by `account_switch_preflight` when CDP is unavailable.
 * Combines high-CPU grace window with short-interval size/mtime verification so low-CPU streaming
 * (both on macOS and Windows) is caught without relying solely on a stale mtime snapshot.
 */
export async function detectActivePbConversationWrite(
  geminiDir: string,
  options: { lsAlive: boolean; maxLsCpu?: number; nowMs?: number; sampleDelayMs?: number }
): Promise<boolean> {
  if (!options.lsAlive) return false;
  const nowMs = options.nowMs ?? Date.now();
  const maxLsCpu = options.maxLsCpu ?? 0;
  const sampleDelayMs = Math.max(20, Math.min(500, Math.floor(options.sampleDelayMs ?? 150)));
  const allowedDataDirs = new Set<string>(ALLOWED_DATA_DIRECTORY_NAMES);
  try {
    const entries: Dirent[] = await readdir(geminiDir, { withFileTypes: true }).catch((): Dirent[] => []);
    const candidates: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !allowedDataDirs.has(entry.name)) continue;
      const convDir = join(geminiDir, entry.name, 'conversations');
      const dirSt = await lstat(convDir).catch(() => null);
      if (!dirSt) continue;
      const files = (await readdir(convDir).catch(() => [] as string[])).filter(f => f.endsWith('.pb'));
      for (let i = 0; i < files.length; i += 32) {
        const batchPaths = files.slice(i, i + 32).map(f => join(convDir, f));
        const stats = await Promise.all(batchPaths.map(p => lstat(p).catch(() => null)));
        for (let j = 0; j < batchPaths.length; j++) {
          const st = stats[j];
          if (!st) continue;
          const ageMs = nowMs - st.mtimeMs;
          if (maxLsCpu >= 20.0 && ageMs < 10_000) return true;
          if (ageMs < 1_500) return true;
          if (ageMs < 4_000) {
            candidates.push({ filePath: batchPaths[j]!, mtimeMs: st.mtimeMs, size: st.size });
          }
        }
      }
    }
    if (candidates.length === 0) return false;
    await new Promise<void>(resolve => setTimeout(resolve, sampleDelayMs));
    const rechecked = await Promise.all(candidates.slice(0, 16).map(c => lstat(c.filePath).catch(() => null)));
    for (let k = 0; k < rechecked.length; k++) {
      const st2 = rechecked[k];
      const prev = candidates[k]!;
      if (st2 && (st2.mtimeMs > prev.mtimeMs || st2.size > prev.size)) {
        return true;
      }
    }
  } catch {}
  return false;
}
