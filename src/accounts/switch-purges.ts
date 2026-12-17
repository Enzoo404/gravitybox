/**
 * 切号恢复记录过期清理、删除守卫与持久化待清理队列（pending-recovery-purges）。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bt } from '../i18n.js';
import { atomicJson } from '../files.js';
import type { ReentrantMutex } from '../mutex.js';
import { withProcessLease } from '../process-lock.js';
import { pathsEqual, unlinkWithRetry } from '../platform/index.js';
import type { Account } from './types.js';
import { sha256, type Journal, type RollbackRecord } from './switch-db.js';
import {
  expiredJournalRecord,
  isNonSensitiveIndexFile,
  journalReferencesAccount,
  tryParseJsonRecord,
} from './switch-journal.js';
import { isOptionalRegularOwnedFile } from './switch-cli-and-reconcile.js';

export interface PendingPurgeEntry {
  id: string;
  email?: string;
  queuedAt: string;
}

export interface SwitchPurgeContext {
  stateDir: string;
  getJournalPath(): string;
  getRollbackPath(): string;
  purgeQueueMutex: ReentrantMutex;
  nowMs(): number;
  locked<T>(operation: () => Promise<T>): Promise<T>;
  guardStopped(): Promise<void>;
  reconcileRollback(): Promise<'none' | 'restored' | 'rolled-back' | 'cli-rollback-pending'>;
  getAccount(id: string): Promise<Account | null>;
}

function pendingPurgesPath(stateDir: string): string {
  return join(stateDir, 'pending-recovery-purges.json');
}

async function withPurgeQueueLock<T>(ctx: SwitchPurgeContext, action: () => Promise<T>): Promise<T> {
  return ctx.purgeQueueMutex.run(
    () => withProcessLease(join(ctx.stateDir, 'pending-recovery-purges.lock'), action),
    { label: 'AccountSwitchService.purgeQueue' },
  );
}

async function readPendingPurges(stateDir: string): Promise<PendingPurgeEntry[]> {
  let raw: string;
  try {
    raw = await readFile(pendingPurgesPath(stateDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('pending-recovery-purges.json has invalid format');
  }
  return parsed.filter(
    (item): item is PendingPurgeEntry =>
      Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' && String((item as Record<string, unknown>).id).trim().length > 0),
  );
}

async function writePendingPurges(
  stateDir: string,
  entries: PendingPurgeEntry[],
  writeQueue: (path: string, value: unknown) => Promise<void> = atomicJson,
): Promise<void> {
  const filePath = pendingPurgesPath(stateDir);
  if (entries.length === 0) {
    try {
      await unlinkWithRetry(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return;
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeQueue(filePath, entries.slice(-200));
}

export async function pruneExpiredRecoveryRecord(ctx: SwitchPurgeContext): Promise<{ pruned: boolean }> {
  try {
    return await ctx.locked(async () => {
      if (await isOptionalRegularOwnedFile(ctx.getRollbackPath())) return { pruned: false };
      let raw: string;
      try {
        raw = await readFile(ctx.getJournalPath(), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pruned: false };
        return { pruned: false };
      }
      const journal = tryParseJsonRecord(raw) as Journal | null;
      if (!journal || journal.status !== 'complete') return { pruned: false };
      const at = Date.parse(journal.at);
      if (Number.isFinite(at) && ctx.nowMs() - at <= 7 * 86400000) return { pruned: false };
      await atomicJson(ctx.getJournalPath(), expiredJournalRecord(journal, ctx.nowMs()));
      return { pruned: true };
    });
  } catch {
    return { pruned: false };
  }
}

export async function readRecoveryInfo(ctx: SwitchPurgeContext) {
  try {
    const journalPath = ctx.getJournalPath();
    let raw = await readFile(journalPath, 'utf8');
    let journal = JSON.parse(raw) as Journal;
    const interruptedUndo = await isOptionalRegularOwnedFile(ctx.getRollbackPath());
    const at = Date.parse(journal.at);
    const isCompleteExpired = !interruptedUndo && journal.status === 'complete' && (!Number.isFinite(at) || ctx.nowMs() - at > 7 * 86400000);
    if (isCompleteExpired) {
      const pruned = await pruneExpiredRecoveryRecord(ctx);
      if (pruned.pruned) {
        raw = await readFile(journalPath, 'utf8');
        journal = JSON.parse(raw) as Journal;
      }
    }
    const parsedAt = Date.parse(journal.at);
    const expiresAt = Number.isFinite(parsedAt) ? new Date(parsedAt + 7 * 86400000).toISOString() : null;
    const pending = interruptedUndo || !['complete', 'rolled-back', 'cleared', 'expired'].includes(journal.status);
    const hasCliCreds = Boolean(journal.cliSnapshots?.some(s => s.existedBefore && s.before !== null && s.before !== '[REDACTED_CLI]'));
    const hasBeforeCreds = Object.values(journal.before ?? {}).some(
      v => typeof v === 'string' && v.length > 0 && v !== '[REDACTED_OAUTH_TOKEN]' && v !== '[REDACTED_STATE_ROW]' && v !== '[REDACTED]'
    );
    const hasFileCreds = Boolean(journal.files?.some(f => {
      if (isNonSensitiveIndexFile(f.path)) return false;
      const beforeRaw = typeof f.before === 'string' && f.before.length > 0 && f.before !== '[REDACTED_ACCOUNT]';
      const afterRaw = typeof f.after === 'string' && f.after.length > 0 && f.after !== '[REDACTED_ACCOUNT]';
      return beforeRaw || afterRaw;
    }));
    const isTerminalHidden = journal.status === 'cleared' || journal.status === 'expired';
    return {
      available: !isTerminalHidden || interruptedUndo,
      status: interruptedUndo ? 'rollback-pending' : journal.status,
      createdAt: journal.at,
      expiresAt,
      pending,
      expired: !pending && (journal.status === 'expired' || !expiresAt || Date.parse(expiresAt) < ctx.nowMs()),
      digest: sha256(raw),
      containsCredentials: interruptedUndo || hasBeforeCreds || hasFileCreds || !!journal.keychainBefore || !!journal.unifiedKeychainBefore || hasCliCreds,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { available: false };
    throw new Error(bt('switch.err.recovery_unreadable'));
  }
}

export async function clearRecoveryJournal(ctx: SwitchPurgeContext, expectedDigest: string): Promise<{ message: string }> {
  const result = await ctx.locked(async () => {
    if (await isOptionalRegularOwnedFile(ctx.getRollbackPath())) {
      throw new Error(bt('switch.err.rollback_unfinished_clear'));
    }
    const journalPath = ctx.getJournalPath();
    const raw = await readFile(journalPath, 'utf8');
    const journal = JSON.parse(raw) as Journal;
    if (sha256(raw) !== expectedDigest) throw new Error(bt('switch.err.recovery_changed_repreview'));
    if (!['complete', 'rolled-back'].includes(journal.status)) {
      throw new Error(bt('switch.err.incomplete_clear_forbidden'));
    }
    await atomicJson(journalPath, {
      version: 1,
      status: 'cleared',
      at: journal.at,
      clearedAt: new Date().toISOString(),
      before: {},
      after: {},
      files: [],
      cliSnapshots: [],
      keychainBefore: null,
      keychainAfter: '',
    });
    return { message: bt('switch.msg.recovery_cleared') };
  });
  await drainPendingRecoveryPurgesQueue(ctx).catch(() => {});
  return result;
}

/**
 * H-34: Coordinate account deletion with any pending `.rollback.json` transaction.
 * Attempts safe convergence if Antigravity is stopped; if a pending rollback still depends
 * on the account being deleted (or cannot safely converge), refuses deletion rather than
 * stranding subsequent switch/rollback operations in ENOENT deadlock.
 */
export async function guardAccountDeletionWithRollback(ctx: SwitchPurgeContext, id: string): Promise<void> {
  const targetId = id.trim();
  if (!targetId) return;
  await ctx.locked(async () => {
    const rollbackPath = ctx.getRollbackPath();
    const journalPath = ctx.getJournalPath();
    const targetAccountFile = join(ctx.stateDir, 'accounts', `${targetId}.json`);

    if (await isOptionalRegularOwnedFile(rollbackPath)) {
      let canReconcile = false;
      try {
        await ctx.guardStopped();
        canReconcile = true;
      } catch {
        canReconcile = false;
      }
      if (canReconcile) {
        try {
          await ctx.reconcileRollback();
        } catch {
          // Fall through to dependency check below.
        }
      }
      if (await isOptionalRegularOwnedFile(rollbackPath)) {
        let dependsOnAccount = true;
        try {
          const record = JSON.parse(await readFile(rollbackPath, 'utf8')) as RollbackRecord;
          if (Array.isArray(record?.files)) {
            dependsOnAccount = record.files.some(
              file => typeof file?.path === 'string' && pathsEqual(file.path, targetAccountFile)
            );
          }
        } catch {
          dependsOnAccount = true;
        }
        if (dependsOnAccount) {
          throw new Error(bt('switch.err.rollback_unfinished_clear'));
        }
      }
    }

    // 即使不存在 .rollback.json，若存在未完成（pending / rolling-back 等）切号日志且依赖目标账号文件，
    // 也必须阻断删除，避免后续 switch / rollback / clear 陷入三重死锁。
    if (await isOptionalRegularOwnedFile(journalPath)) {
      const terminalStatuses = new Set(['complete', 'rolled-back', 'cleared', 'expired']);
      let journalBlocksDelete = true;
      try {
        const journal = JSON.parse(await readFile(journalPath, 'utf8')) as Journal;
        if (journal && typeof journal.status === 'string' && terminalStatuses.has(journal.status)) {
          journalBlocksDelete = false;
        } else if (journal && Array.isArray(journal.files)) {
          journalBlocksDelete =
            journal.files.some(file => typeof file?.path === 'string' && pathsEqual(file.path, targetAccountFile)) ||
            journalReferencesAccount(journal, { id: targetId });
        }
      } catch {
        journalBlocksDelete = true;
      }
      if (journalBlocksDelete) {
        throw new Error(bt('switch.err.rollback_unfinished_clear'));
      }
    }
  });
}

/**
 * 03: Persist recovery-purge intent durably BEFORE committing account deletion.
 * Unlike best-effort helpers, read/write errors propagate so deletion cannot silently drop or overwrite purge intent.
 */
export async function preparePendingRecoveryPurgeEntry(
  ctx: SwitchPurgeContext,
  target: { id: string; email?: string | null },
  options?: { writeQueue?: (path: string, value: unknown) => Promise<void> },
): Promise<void> {
  const id = target.id.trim();
  if (!id) return;
  const email = typeof target.email === 'string' && target.email.trim() ? target.email.trim().toLowerCase() : undefined;
  await withPurgeQueueLock(ctx, async () => {
    const current = await readPendingPurges(ctx.stateDir);
    const filtered = current.filter(item => item.id !== id && (!email || (item.email || '').toLowerCase() !== email));
    filtered.push({ id, ...(email ? { email } : {}), queuedAt: new Date().toISOString() });
    await writePendingPurges(ctx.stateDir, filtered, options?.writeQueue ?? atomicJson);
  });
}

async function upsertPendingRecoveryPurge(
  ctx: SwitchPurgeContext,
  target: { id: string; email?: string | null },
  options?: { writeQueue?: (path: string, value: unknown) => Promise<void> },
): Promise<boolean> {
  try {
    await preparePendingRecoveryPurgeEntry(ctx, target, options);
    return true;
  } catch {
    return false;
  }
}

async function removePendingRecoveryPurge(
  ctx: SwitchPurgeContext,
  target: { id: string; email?: string | null },
): Promise<void> {
  const id = target.id.trim();
  const email = typeof target.email === 'string' && target.email.trim() ? target.email.trim().toLowerCase() : '';
  await withPurgeQueueLock(ctx, async () => {
    let current: PendingPurgeEntry[];
    try {
      current = await readPendingPurges(ctx.stateDir);
    } catch {
      return;
    }
    const next = current.filter(item => item.id !== id && (!email || (item.email || '').toLowerCase() !== email));
    if (next.length !== current.length) {
      await writePendingPurges(ctx.stateDir, next).catch(() => {});
    }
  });
}

export async function purgeRecoveryForDeletedAccountRecord(
  ctx: SwitchPurgeContext,
  target: { id: string; email?: string | null },
  options?: {
    persistOnFailure?: boolean;
    writeJournal?: (path: string, value: unknown) => Promise<void>;
    writeQueue?: (path: string, value: unknown) => Promise<void>;
  },
): Promise<{
  cleared: boolean;
  pending: boolean;
  reason: 'cleared' | 'missing' | 'unreadable' | 'already_cleared' | 'rollback_pending' | 'pending' | 'unmatched' | 'write_failed' | 'lock_busy';
}> {
  const shouldPersist = options?.persistOnFailure !== false;
  const writeJournal = options?.writeJournal ?? atomicJson;
  if (shouldPersist) {
    await upsertPendingRecoveryPurge(ctx, target, options);
  }
  try {
    const result = await ctx.locked(async () => {
      if (await isOptionalRegularOwnedFile(ctx.getRollbackPath())) {
        return { cleared: false, pending: true, reason: 'rollback_pending' as const };
      }
      const journalPath = ctx.getJournalPath();
      let raw: string;
      try {
        raw = await readFile(journalPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { cleared: false, pending: false, reason: 'missing' as const };
        }
        return { cleared: false, pending: true, reason: 'unreadable' as const };
      }
      const journal = tryParseJsonRecord(raw) as Journal | null;
      if (!journal || typeof journal.status !== 'string') {
        return { cleared: false, pending: true, reason: 'unreadable' as const };
      }
      if (journal.status === 'cleared' || journal.status === 'expired') {
        return { cleared: false, pending: false, reason: 'already_cleared' as const };
      }
      if (!['complete', 'rolled-back'].includes(journal.status)) {
        return { cleared: false, pending: true, reason: 'pending' as const };
      }
      if (!journalReferencesAccount(journal, target)) {
        return { cleared: false, pending: false, reason: 'unmatched' as const };
      }
      try {
        await writeJournal(journalPath, {
          version: 1,
          status: 'cleared',
          at: journal.at,
          clearedAt: new Date().toISOString(),
          before: {},
          after: {},
          files: [],
          cliSnapshots: [],
          keychainBefore: null,
          keychainAfter: '',
        });
      } catch {
        return { cleared: false, pending: true, reason: 'write_failed' as const };
      }
      return { cleared: true, pending: false, reason: 'cleared' as const };
    });
    if (!result.pending && shouldPersist) {
      await removePendingRecoveryPurge(ctx, target);
    }
    return result;
  } catch {
    return { cleared: false, pending: true, reason: 'lock_busy' };
  }
}

export async function drainPendingRecoveryPurgesQueue(
  ctx: SwitchPurgeContext,
  options?: {
    writeJournal?: (path: string, value: unknown) => Promise<void>;
  },
): Promise<{ processed: number; cleared: number; remaining: number }> {
  let entries: PendingPurgeEntry[];
  try {
    entries = await withPurgeQueueLock(ctx, () => readPendingPurges(ctx.stateDir));
  } catch {
    // Queue file temporarily unreadable — leave it untouched so queued purges are never lost.
    return { processed: 0, cleared: 0, remaining: 1 };
  }
  if (entries.length === 0) {
    return { processed: 0, cleared: 0, remaining: 0 };
  }
  let cleared = 0;
  const completedEntries: Array<{ id: string; queuedAt: string }> = [];
  for (const entry of entries) {
    // H-27: Three-state account existence probe — distinguish exists, absent, and unknown (read error).
    // Only scrub recovery data when the account is definitively absent.
    let accountPresence: 'exists' | 'absent' | 'unknown';
    try {
      const found = await ctx.getAccount(entry.id);
      accountPresence = found ? 'exists' : 'absent';
    } catch {
      accountPresence = 'unknown';
    }
    if (accountPresence === 'unknown') {
      continue;
    }
    if (accountPresence === 'exists') {
      completedEntries.push({ id: entry.id, queuedAt: entry.queuedAt });
      continue;
    }
    const res = await purgeRecoveryForDeletedAccountRecord(
      ctx,
      { id: entry.id, email: entry.email ?? null },
      { persistOnFailure: false, ...(options?.writeJournal ? { writeJournal: options.writeJournal } : {}) },
    );
    if (res.cleared) cleared += 1;
    if (!res.pending) {
      completedEntries.push({ id: entry.id, queuedAt: entry.queuedAt });
    }
  }
  // H-32: Re-read the latest queue under lock and remove only confirmed-completed (id, queuedAt) pairs
  // so tasks enqueued concurrently during draining are never overwritten or dropped.
  const remainingCount = await withPurgeQueueLock(ctx, async () => {
    let latest: PendingPurgeEntry[];
    try {
      latest = await readPendingPurges(ctx.stateDir);
    } catch {
      return entries.length;
    }
    const next = latest.filter(
      item => !completedEntries.some(done => done.id === item.id && done.queuedAt === item.queuedAt),
    );
    if (next.length !== latest.length) {
      try {
        await writePendingPurges(ctx.stateDir, next);
        return next.length;
      } catch {
        // Persist/unlink failed — report actual on-disk queue count rather than falsely returning 0.
        return latest.length;
      }
    }
    return latest.length;
  });
  return { processed: entries.length, cleared, remaining: remainingCount };
}
