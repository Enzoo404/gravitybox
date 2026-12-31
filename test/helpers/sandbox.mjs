import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Windows EBUSY-safe recursive removal with bounded retries.
 */
export async function rmRetry(target, opts = {}) {
  if (!target) return;
  const { recursive = true, force = true, maxRetries = 10, retryDelay = 50, ...rest } = opts;
  await rm(target, { recursive, force, maxRetries, retryDelay, ...rest });
}

/**
 * Synchronous Windows EBUSY-safe recursive removal with bounded retries.
 */
export function rmSyncRetry(target, opts = {}) {
  if (!target) return;
  const { recursive = true, force = true, maxRetries = 10, retryDelay = 50, ...rest } = opts;
  rmSync(target, { recursive, force, maxRetries, retryDelay, ...rest });
}

/**
 * Create an isolated temporary directory with a LIFO cleanup stack.
 * Registered handles (SQLite, UsageLedger, HTTP/IPC servers, child processes)
 * are closed in reverse registration order BEFORE removing the directory,
 * avoiding Windows EBUSY cleanup failures.
 */
export async function createSandbox(t, prefix = 'gb-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const cleanups = [];
  let cleaned = false;

  const register = (fn) => {
    if (typeof fn === 'function') {
      cleanups.push(fn);
    }
    return fn;
  };

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        await fn();
      } catch {
        // Best-effort handle release so remaining cleanups and rmRetry still run.
      }
    }
    await rmRetry(dir).catch(() => {});
  };

  if (t && typeof t.after === 'function') {
    t.after(cleanup);
  }

  return {
    dir,
    join: (...segments) => join(dir, ...segments),
    register,
    cleanup,
  };
}
