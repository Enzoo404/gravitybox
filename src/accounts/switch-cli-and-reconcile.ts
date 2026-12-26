/**
 * 切号附属 CLI 凭据快照/同步/恢复、进程守卫、历史归档与中断回滚对账（reconcileRollback）。
 */

import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bt } from '../i18n.js';
import { atomicJson, atomicText } from '../files.js';
import type { ApplicationTarget } from '../application-target.js';
import { sampleAntigravityProcesses, type AntigravityProcessClassification } from '../antigravity-processes.js';
import {
  appProcesses,
  classifyWindowsProcesses,
  defaultAntigravityInstallDirs,
  isWindows,
  pathsEqual,
  unlinkWithRetry,
} from '../platform/index.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  type KeychainAdapter,
} from '../account-keychain.js';
import type { Account } from './types.js';
import {
  DatabaseTransaction,
  rowsDigest,
  type CliSnapshot,
  type Journal,
  type RollbackRecord,
  type SavedFile,
} from './switch-db.js';
import {
  completedRollbackJournal,
  pendingCliRollbackJournal,
  resolveManagedFileTarget,
  sanitizeJournalCliSnapshots,
  sanitizeJournalFiles,
  sanitizeJournalRows,
} from './switch-journal.js';
import {
  applyUnifiedFlagSnapshots,
  hasRecordedUnifiedSlotState,
  isAllowedRollbackFile,
  isAllowedUnifiedFlagPath,
  matchesRecordedKeychainValue,
  type SwitchGeminiDirSource,
  type UnifiedKeychainRestoreSpec,
} from './switch-slots.js';
import {
  assertRegularOwnedFile,
  isAllowedCliCredentialPath,
  isOptionalRegularOwnedFile,
  restoreCliSnapshots,
} from './switch-cli-credentials.js';

export {
  assertRegularOwnedFile,
  getCliCredentialPaths,
  isAllowedCliCredentialPath,
  isOptionalRegularOwnedFile,
  resolveAllowedCliCredentialPath,
  resolveRollbackCliPayload,
  restoreCliSnapshots,
  snapshotExistingCliCredentials,
  syncExistingCliCredentials,
} from './switch-cli-credentials.js';

export interface SwitchCliReconcileContext {
  stateDir: string;
  getProfile(): string;
  getTarget(): ApplicationTarget;
  getJournalPath(): string;
  getRollbackPath(): string;
  keychain: KeychainAdapter;
  homeDir?: string;
  geminiDir?: string;
  writeCliText?: (path: string, content: string) => Promise<void>;
  isRunning?: () => Promise<boolean>;
  inspectProcesses?: () => Promise<AntigravityProcessClassification>;
  database(path: string): DatabaseTransaction;
  getAccount(id: string): Promise<Account | null>;
  invalidateRuntimeCaches(): void;
}

/** Reconcile an interrupted undo using the committed database as the decision point.
 * All resources are compared against both recorded states before any overwrite.
 * The durable record survives a compensation failure and can be retried after restart.
 */
export async function reconcileRollbackTransaction(
  ctx: SwitchCliReconcileContext,
): Promise<'none' | 'restored' | 'rolled-back' | 'cli-rollback-pending'> {
  const rollbackPath = ctx.getRollbackPath();
  const journalPath = ctx.getJournalPath();
  let record: RollbackRecord;
  try {
    await assertRegularOwnedFile(rollbackPath);
    record = JSON.parse(await readFile(rollbackPath, 'utf8')) as RollbackRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  const dbPath = join(ctx.getProfile(), 'User', 'globalStorage', 'state.vscdb');
  const hasInvalidUnifiedFlags = Boolean(
    record.unifiedFlagSnapshots !== undefined && (
      !Array.isArray(record.unifiedFlagSnapshots) ||
      record.unifiedFlagSnapshots.some(flag =>
        !flag || typeof flag.path !== 'string' || !isAllowedUnifiedFlagPath(ctx, flag.path)
      )
    )
  );
  const hasInvalidCliSnapshots = (list: unknown): boolean => Boolean(
    list !== undefined && (
      !Array.isArray(list) ||
      list.some(snap =>
        !snap || typeof (snap as CliSnapshot).path !== 'string' || !isAllowedCliCredentialPath(ctx, (snap as CliSnapshot).path)
      )
    )
  );
  if (
    record.version !== 1 ||
    !['prepared', 'committed'].includes(record.phase) ||
    !pathsEqual(record.databasePath, dbPath) ||
    !Array.isArray(record.files) ||
    record.files.some(f => !f || typeof f.path !== 'string' || !isAllowedRollbackFile(ctx.stateDir, f.path)) ||
    hasInvalidUnifiedFlags ||
    hasInvalidCliSnapshots(record.cliSnapshots) ||
    hasInvalidCliSnapshots(record.originalJournal?.cliSnapshots)
  ) {
    throw new Error(bt('switch.err.rollback_identity'));
  }
  const currentJournal = JSON.parse(await readFile(journalPath, 'utf8')) as Journal;
  const isOptionalStringArray = (value: unknown): boolean =>
    value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'));
  if (!isOptionalStringArray(currentJournal.cliSyncedPaths) || !isOptionalStringArray(currentJournal.cliWarnings)) {
    throw new Error(bt('switch.err.journal_modified'));
  }
  // R2-P1-01: Strip controlled CLI outcome metadata when comparing journal identity so rollback's
  // own completed journal (with cliSyncedPaths/cliWarnings) is always accepted on retry/recovery.
  const stripControlledCliMeta = (j: Journal): Journal => {
    const copy: Journal = { ...j };
    delete copy.cliSyncedPaths;
    delete copy.cliWarnings;
    return copy;
  };
  const original = record.originalJournal;
  const knownJournals = [
    stripControlledCliMeta(original),
    stripControlledCliMeta({ ...original, status: 'rolling-back' }),
    stripControlledCliMeta(completedRollbackJournal(original)),
  ];
  const canonicalCurrent = JSON.stringify(stripControlledCliMeta(currentJournal));
  let journalMatchesKnown = knownJournals.some(value => JSON.stringify(value) === canonicalCurrent);
  // 10-handoff: Also accept cli-rollback-pending written right before rollbackPath unlinks,
  // verifying desktop fields match pendingCliRollback(original, []) and every remaining CLI
  // snapshot belongs verbatim to the original transaction's snapshot set.
  if (!journalMatchesKnown && currentJournal.status === 'cli-rollback-pending') {
    const allowedCliSet = new Set(
      (record.cliSnapshots ?? original.cliSnapshots ?? []).map(snap => JSON.stringify(snap)),
    );
    const currentCliList = Array.isArray(currentJournal.cliSnapshots) ? currentJournal.cliSnapshots : null;
    const cliSubsetValid = Boolean(
      currentCliList &&
      currentCliList.length > 0 &&
      currentCliList.every(snap => allowedCliSet.has(JSON.stringify(snap))),
    );
    const expectedPendingBase = JSON.stringify(
      stripControlledCliMeta(pendingCliRollbackJournal(original, [])),
    );
    const currentPendingBase = JSON.stringify(
      stripControlledCliMeta({ ...currentJournal, cliSnapshots: [] }),
    );
    if (cliSubsetValid && currentPendingBase === expectedPendingBase) {
      journalMatchesKnown = true;
    }
  }
  if (!journalMatchesKnown) {
    throw new Error(bt('switch.err.journal_modified'));
  }
  if (await isOptionalRegularOwnedFile(dbPath) !== record.hadDatabase) {
    throw new Error(bt('switch.err.db_changed_rollback_kept'));
  }
  const tx = record.hadDatabase ? ctx.database(dbPath) : undefined;
  try {
    await tx?.begin();
    const rows = tx ? await tx.rows() : {};
    const isBefore = rowsDigest(rows) === rowsDigest(record.rowsBefore);
    const isAfter = rowsDigest(rows) === rowsDigest(record.rowsAfter);
    if (!isBefore && !isAfter) throw new Error(bt('switch.err.db_external_modified'));
    const committed = isAfter && (
      !isBefore ||
      record.phase === 'committed' ||
      currentJournal.status === 'rolled-back' ||
      currentJournal.status === 'cli-rollback-pending'
    );
    for (const file of record.files) {
      await assertRegularOwnedFile(file.path);
      const value = await readFile(file.path, 'utf8');
      if (value !== file.before && value !== file.after && !resolveManagedFileTarget(file, value, committed ? 'after' : 'before')) {
        throw new Error(bt('switch.err.account_file_external'));
      }
    }
    const checkLegacy = !record.legacyKeychainUntouched;
    const password = checkLegacy
      ? await ctx.keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY)
      : null;
    if (checkLegacy && password !== record.keychainBefore && password !== record.keychainAfter) {
      throw new Error(bt('switch.err.keychain_external'));
    }
    const checkUnified = hasRecordedUnifiedSlotState(record);
    const unifiedPassword = checkUnified
      ? await ctx.keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED)
      : null;
    const unifiedBefore = record.unifiedKeychainBefore ?? null;
    const unifiedAfter = record.unifiedKeychainAfter ?? null;
    if (checkUnified && unifiedPassword !== unifiedBefore && unifiedPassword !== unifiedAfter) {
      throw new Error(bt('switch.err.keychain_external'));
    }
    for (const file of record.files) {
      const current = await readFile(file.path, 'utf8');
      const desired = committed
        ? (current === file.after ? file.after : (resolveManagedFileTarget(file, current, 'after') ?? file.after))
        : (current === file.before ? file.before : (resolveManagedFileTarget(file, current, 'before') ?? file.before));
      if (current !== desired) await atomicText(file.path, desired);
    }
    if (checkLegacy) {
      const desiredPassword = committed ? record.keychainAfter : record.keychainBefore;
      if (password !== desiredPassword) {
        if (desiredPassword === null) {
          await ctx.keychain.deletePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY);
        } else {
          await ctx.keychain.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY, desiredPassword);
        }
      }
    }
    if (checkUnified) {
      const desiredUnified = committed ? unifiedAfter : unifiedBefore;
      if (unifiedPassword !== desiredUnified) {
        if (desiredUnified === null) {
          await ctx.keychain.deletePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
        } else {
          await ctx.keychain.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED, desiredUnified);
        }
      }
      // committed=true 表示回滚已提交（恢复切号前 before 状态），committed=false 表示保留切号后 after 状态。
      await applyUnifiedFlagSnapshots(record.unifiedFlagSnapshots, committed ? 'before' : 'after', ctx);
    }
    // No database rewrite: its observed committed state selected which file/keychain state to keep.
    await tx?.finish(false);
    // R2-P1-01 & P1-03 & S01: Converge agy CLI snapshots BEFORE marking rolled-back and unlinking rollbackPath.
    // If any CLI snapshot fails with a retryable I/O error, persist cli-rollback-pending instead of terminal rolled-back.
    let cliStillPending = false;
    if (committed) {
      const cliSnapshots =
        currentJournal.status === 'cli-rollback-pending' && Array.isArray(currentJournal.cliSnapshots)
          ? currentJournal.cliSnapshots
          : (record.cliSnapshots ?? original.cliSnapshots);
      const cliSync = await restoreCliSnapshots(ctx, cliSnapshots, original);
      if (cliSync.retryableSnapshots.length > 0) {
        cliStillPending = true;
        await atomicJson(journalPath, {
          ...pendingCliRollbackJournal(original, cliSync.retryableSnapshots),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
      } else {
        await atomicJson(journalPath, {
          ...completedRollbackJournal(original),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
      }
    } else {
      await atomicJson(journalPath, original);
    }
    await unlinkWithRetry(rollbackPath);
    ctx.invalidateRuntimeCaches();
    return committed ? (cliStillPending ? 'cli-rollback-pending' : 'rolled-back') : 'restored';
  } finally {
    await tx?.close();
  }
}

export async function guardAntigravityStopped(
  ctx: Pick<SwitchCliReconcileContext, 'getTarget' | 'isRunning' | 'inspectProcesses'>,
): Promise<void> {
  if (ctx.isRunning) {
    if (await ctx.isRunning()) throw new Error(bt('switch.err.stop_app_first'));
    return;
  }
  const target = ctx.getTarget();
  if (!ctx.inspectProcesses && isWindows()) {
    const candidateRoots = new Set<string>([target.appPath]);
    for (const dir of defaultAntigravityInstallDirs()) {
      candidateRoots.add(join(dir, 'Antigravity'));
      candidateRoots.add(join(dir, 'Antigravity - Insiders'));
      candidateRoots.add(join(dir, 'Antigravity Insiders'));
      candidateRoots.add(join(dir, 'Antigravity-Insiders'));
    }
    const procs = await appProcesses(Array.from(candidateRoots));
    const classified = classifyWindowsProcesses(procs, target.appPath);
    if (classified.insidersRunning || classified.uiRunning) {
      throw new Error(bt('switch.err.stop_app_first'));
    }
    if (classified.detachedDaemons.length > 0) {
      const kinds = classified.detachedDaemonKinds
        .map(kind => bt(`switch.daemon_kind.${kind}`))
        .join(', ');
      const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
      throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
    }
    return;
  }
  const classified = ctx.inspectProcesses
    ? await ctx.inspectProcesses()
    : await sampleAntigravityProcesses({ appPath: target.appPath, checkInsiders: true });
  if (classified.insidersRunning || classified.uiRunning) {
    throw new Error(bt('switch.err.stop_app_first'));
  }
  if (classified.detachedDaemons.length > 0) {
    const kinds = classified.detachedDaemonKinds
      .map(kind => bt(`switch.daemon_kind.${kind}`))
      .join(', ');
    const pids = classified.detachedDaemons.map(d => d.pid).join(', ');
    throw new Error(bt('switch.err.detached_daemon_running', { kinds, pids }));
  }
}

export async function archivePreviousJournal(stateDir: string, previous: Journal): Promise<void> {
  const backupsDir = join(stateDir, 'account-switch-backups');
  const sanitized: Journal = {
    ...previous,
    before: sanitizeJournalRows(previous.before),
    after: sanitizeJournalRows(previous.after),
    keychainBefore: previous.keychainBefore ? '[REDACTED]' : null,
    keychainAfter: previous.keychainAfter ? '[REDACTED]' : '',
    ...(previous.unifiedKeychainBefore !== undefined
      ? { unifiedKeychainBefore: previous.unifiedKeychainBefore ? '[REDACTED]' : null }
      : {}),
    ...(previous.unifiedKeychainAfter !== undefined
      ? { unifiedKeychainAfter: previous.unifiedKeychainAfter ? '[REDACTED]' : null }
      : {}),
    files: sanitizeJournalFiles(previous.files),
    ...(previous.cliSnapshots ? { cliSnapshots: sanitizeJournalCliSnapshots(previous.cliSnapshots) } : {}),
  };
  const now = Date.now();
  await atomicJson(join(backupsDir, `${now}_${randomUUID().slice(0, 8)}.json`), sanitized);
  // 最多保留最近 3 份历史切号归档，按确凿时间戳排序清理早期记录
  const list = (await readdir(backupsDir).catch(() => [] as string[])).filter(n => n.endsWith('.json'));
  if (list.length > 3) {
    const filesWithTime = await Promise.all(list.map(async name => {
      const p = join(backupsDir, name);
      const match = name.match(/^(\d+)_/);
      if (match) return { path: p, time: Number(match[1]) };
      const st = await lstat(p).catch(() => null);
      return { path: p, time: st?.mtimeMs ?? 0 };
    }));
    filesWithTime.sort((a, b) => a.time - b.time);
    for (const item of filesWithTime.slice(0, filesWithTime.length - 3)) {
      await unlink(item.path).catch(() => {});
    }
  }
}

export async function restoreManagedFilesAndKeychain(
  keychain: KeychainAdapter,
  files: SavedFile[],
  keychainBefore: string | null,
  keychainAfter: string,
  keychainAfterDigest?: string,
  unifiedSpec?: UnifiedKeychainRestoreSpec,
  pathGuardCtx?: SwitchGeminiDirSource,
): Promise<void> {
  if (pathGuardCtx) {
    if (!Array.isArray(files) || files.some(f => !f || typeof f.path !== 'string' || !isAllowedRollbackFile(pathGuardCtx.stateDir, f.path))) {
      throw new Error(bt('switch.err.rollback_identity'));
    }
    if (
      unifiedSpec?.unifiedFlagSnapshots !== undefined && (
        !Array.isArray(unifiedSpec.unifiedFlagSnapshots) ||
        unifiedSpec.unifiedFlagSnapshots.some(flag =>
          !flag || typeof flag.path !== 'string' || !isAllowedUnifiedFlagPath(pathGuardCtx, flag.path)
        )
      )
    ) {
      throw new Error(bt('switch.err.rollback_identity'));
    }
  }
  const resolvedTargets: Array<{ path: string; current: string; target: string }> = [];
  for (const file of files) {
    const value = await readFile(file.path, 'utf8');
    const target = resolveManagedFileTarget(file, value, 'before');
    if (target === null) throw new Error(bt('switch.err.files_changed_after'));
    resolvedTargets.push({ path: file.path, current: value, target });
  }
  const checkLegacy = !unifiedSpec?.legacyKeychainUntouched;
  let matchesLegacyBefore = true;
  if (checkLegacy) {
    const current = await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY);
    const legacyMatch = matchesRecordedKeychainValue(current, keychainBefore, keychainAfter, keychainAfterDigest);
    if (!legacyMatch.matchesBefore && !legacyMatch.matchesAfter) throw new Error(bt('switch.err.keychain_updated'));
    matchesLegacyBefore = legacyMatch.matchesBefore;
  }
  const checkUnified = hasRecordedUnifiedSlotState(unifiedSpec);
  let matchesUnifiedBefore = true;
  const unifiedBefore = unifiedSpec?.unifiedKeychainBefore ?? null;
  if (checkUnified) {
    const currentUnified = await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
    const unifiedMatch = matchesRecordedKeychainValue(
      currentUnified,
      unifiedBefore,
      unifiedSpec?.unifiedKeychainAfter,
      unifiedSpec?.unifiedKeychainAfterDigest,
    );
    if (!unifiedMatch.matchesBefore && !unifiedMatch.matchesAfter) throw new Error(bt('switch.err.keychain_updated'));
    matchesUnifiedBefore = unifiedMatch.matchesBefore;
  }
  let firstError: unknown = null;
  for (const item of resolvedTargets) {
    if (item.current === item.target) continue;
    try {
      await atomicText(item.path, item.target);
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  if (checkLegacy && !matchesLegacyBefore) {
    try {
      if (keychainBefore === null) {
        await keychain.deletePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY);
      } else {
        await keychain.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY, keychainBefore);
      }
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  if (checkUnified) {
    if (!matchesUnifiedBefore) {
      try {
        if (unifiedBefore === null) {
          await keychain.deletePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
        } else {
          await keychain.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED, unifiedBefore);
        }
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    try {
      await applyUnifiedFlagSnapshots(unifiedSpec?.unifiedFlagSnapshots, 'before', pathGuardCtx);
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  if (firstError !== null) throw firstError;
}
