/**
 * 切号附属 CLI 凭据快照/同步/恢复、进程守卫、历史归档与中断回滚对账（reconcileRollback）。
 */

import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bt } from '../i18n.js';
import { atomicJson, atomicText, sanitizeError } from '../files.js';
import type { ApplicationTarget } from '../application-target.js';
import { sampleAntigravityProcesses, type AntigravityProcessClassification } from '../antigravity-processes.js';
import {
  appProcesses,
  classifyWindowsProcesses,
  defaultAntigravityInstallDirs,
  isOwnedByCurrentUser,
  isWindows,
  pathsEqual,
  unlinkWithRetry,
} from '../platform/index.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  ANTIGRAVITY_LEGACY_TOKEN_FILE,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  isUnifiedOauthAccount,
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
  isNonSensitiveIndexFile,
  pendingCliRollbackJournal,
  resolveManagedFileTarget,
  sanitizeJournalCliSnapshots,
  sanitizeJournalFiles,
  sanitizeJournalRows,
  tryParseJsonRecord,
} from './switch-journal.js';
import {
  applyUnifiedFlagSnapshots,
  digestSecretValue,
  hasRecordedUnifiedSlotState,
  isAllowedRollbackFile,
  isAllowedUnifiedFlagPath,
  matchesRecordedKeychainValue,
  resolveSwitchGeminiDir,
  verifySecretDigest,
  type SwitchGeminiDirSource,
  type UnifiedKeychainRestoreSpec,
} from './switch-slots.js';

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

export async function assertRegularOwnedFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
    throw new Error(bt('switch.err.invalid_login_file'));
  }
}

export async function isOptionalRegularOwnedFile(path: string): Promise<boolean> {
  try {
    await assertRegularOwnedFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function getCliCredentialPaths(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
  options?: { targetUnified?: boolean },
): string[] {
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  if (!baseGeminiDir) return [];
  if (options?.targetUnified) {
    return [
      join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      join(baseGeminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE),
    ];
  }
  return [
    join(baseGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(baseGeminiDir, ANTIGRAVITY_LEGACY_TOKEN_FILE),
  ];
}

export function resolveAllowedCliCredentialPath(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
  filePath: string,
): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (filePath.split(/[\\/]+/).includes('..')) return null;
  const allowed = new Set([
    ...getCliCredentialPaths(ctx, { targetUnified: false }),
    ...getCliCredentialPaths(ctx, { targetUnified: true }),
  ]);
  for (const candidate of allowed) {
    if (pathsEqual(filePath, candidate)) return candidate;
  }
  return null;
}

export function isAllowedCliCredentialPath(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
  filePath: string,
): boolean {
  return resolveAllowedCliCredentialPath(ctx, filePath) !== null;
}

function getStaleUnifiedTokenFilePath(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
): string | null {
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  return baseGeminiDir ? join(baseGeminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE) : null;
}

/**
 * 附属同步本机已存在的同源 agy CLI 凭据文件（非侵入：文件不存在绝不创建；不进入 journal.files 严格摘要锁）。
 * 切换到 Legacy 槽位时，若残留 Unified 文件回退凭据则同步清理，防止 Antigravity 文件模式回读旧号。
 */
export async function syncExistingCliCredentials(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
  payloadJson: string | null,
  options?: { targetUnified?: boolean },
): Promise<{ syncedPaths: string[]; warnings: string[] }> {
  const syncedPaths: string[] = [];
  const warnings: string[] = [];
  if (!payloadJson) return { syncedPaths, warnings };
  const targetUnified = options?.targetUnified === true;
  for (const cliPath of getCliCredentialPaths(ctx, { targetUnified })) {
    try {
      const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (!info) continue;
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
        warnings.push(`${cliPath}: skipped non-regular or non-user file`);
        continue;
      }
      await atomicText(cliPath, payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`);
      syncedPaths.push(cliPath);
    } catch (error) {
      warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
    }
  }
  if (!targetUnified) {
    const staleUnifiedPath = getStaleUnifiedTokenFilePath(ctx);
    if (staleUnifiedPath) {
      try {
        const info = await lstat(staleUnifiedPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null;
          throw err;
        });
        if (info) {
          if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
            warnings.push(`${staleUnifiedPath}: skipped non-regular or non-user file`);
          } else {
            await unlinkWithRetry(staleUnifiedPath);
            syncedPaths.push(staleUnifiedPath);
          }
        }
      } catch (error) {
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
  }
  return { syncedPaths, warnings };
}

export async function resolveRollbackCliPayload(
  ctx: Pick<SwitchCliReconcileContext, 'getAccount'>,
  journal: Journal,
): Promise<string | null> {
  for (const rawBefore of [journal.unifiedKeychainBefore, journal.keychainBefore]) {
    const decodedBefore = decodeKeychainOauthPayload(rawBefore);
    if (!decodedBefore) continue;
    try {
      const parsed = tryParseJsonRecord(decodedBefore);
      const tokenRec = parsed?.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
        ? parsed.token as Record<string, unknown>
        : null;
      if (parsed && tokenRec && typeof tokenRec.refresh_token === 'string' && tokenRec.refresh_token) {
        return JSON.stringify(parsed);
      }
    } catch {}
  }
  const indexSnapshot = (journal.files || []).find(f => isNonSensitiveIndexFile(f.path));
  if (indexSnapshot?.before) {
    try {
      const prevIndex = JSON.parse(indexSnapshot.before) as { current_account_id?: string | null };
      const prevId = prevIndex?.current_account_id;
      if (typeof prevId === 'string' && prevId) {
        const prevAcc = await ctx.getAccount(prevId).catch(() => null);
        if (prevAcc?.token?.refresh_token) {
          return buildGoOauthPayload(prevAcc);
        }
      }
    } catch {}
  }
  return null;
}

export async function snapshotExistingCliCredentials(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir'>,
  payloadJson: string | null,
  acc: Account,
): Promise<CliSnapshot[]> {
  const snapshots: CliSnapshot[] = [];
  const targetUnified = isUnifiedOauthAccount(acc);
  const afterText = payloadJson ? (payloadJson.endsWith('\n') ? payloadJson : `${payloadJson}\n`) : null;
  const afterDigest = afterText ? digestSecretValue(afterText) : undefined;
  const afterRefreshDigest = acc.token?.refresh_token ? digestSecretValue(acc.token.refresh_token) : undefined;
  for (const cliPath of getCliCredentialPaths(ctx, { targetUnified })) {
    const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!info) continue;
    if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
    const before = await readFile(cliPath, 'utf8');
    snapshots.push({
      path: cliPath,
      existedBefore: true,
      before,
      ...(afterDigest ? { afterDigest } : {}),
      ...(acc.email ? { afterEmail: acc.email } : {}),
      ...(afterRefreshDigest ? { afterRefreshDigest } : {}),
    });
  }
  if (!targetUnified) {
    const staleUnifiedPath = getStaleUnifiedTokenFilePath(ctx);
    if (staleUnifiedPath) {
      const info = await lstat(staleUnifiedPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (info && info.isFile() && !info.isSymbolicLink() && isOwnedByCurrentUser(info)) {
        const before = await readFile(staleUnifiedPath, 'utf8');
        snapshots.push({
          path: staleUnifiedPath,
          existedBefore: true,
          before,
          deletedAfter: true,
        });
      }
    }
  }
  return snapshots;
}

export async function restoreCliSnapshots(
  ctx: Pick<SwitchCliReconcileContext, 'stateDir' | 'homeDir' | 'geminiDir' | 'writeCliText' | 'getAccount'>,
  snapshots: CliSnapshot[] | undefined,
  fallbackJournal?: Journal,
): Promise<{
  syncedPaths: string[];
  warnings: string[];
  retryableSnapshots: CliSnapshot[];
  externalConflictPaths: string[];
}> {
  const writeCli = ctx.writeCliText ?? atomicText;
  if (Array.isArray(snapshots)) {
    if (snapshots.length === 0) {
      return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    }
  } else if (fallbackJournal) {
    const fallbackPayload = await resolveRollbackCliPayload(ctx, fallbackJournal);
    if (!fallbackPayload) return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    const indexSnap = (fallbackJournal.files || []).find(f => isNonSensitiveIndexFile(f.path));
    const afterIndex = indexSnap?.after ? tryParseJsonRecord(indexSnap.after) : null;
    const afterAccounts = Array.isArray(afterIndex?.accounts) ? afterIndex.accounts : null;
    const afterAcc = afterAccounts?.find((item): item is Record<string, unknown> => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      return (item as Record<string, unknown>).id === afterIndex?.current_account_id;
    }) ?? null;
    const switchedToEmail = typeof afterAcc?.email === 'string' ? afterAcc.email.trim().toLowerCase() : '';
    if (!switchedToEmail) return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
    const syncedPaths: string[] = [];
    const warnings: string[] = [];
    const retryableSnapshots: CliSnapshot[] = [];
    const externalConflictPaths: string[] = [];
    const payloadWithNl = fallbackPayload.endsWith('\n') ? fallbackPayload : `${fallbackPayload}\n`;
    for (const cliPath of getCliCredentialPaths(ctx)) {
      try {
        const info = await lstat(cliPath).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
        if (!info || !info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) continue;
        const cur = tryParseJsonRecord(await readFile(cliPath, 'utf8'));
        const curToken = cur?.token && typeof cur.token === 'object' && !Array.isArray(cur.token)
          ? cur.token as Record<string, unknown>
          : null;
        const curEmail = String(curToken?.email ?? cur?.id_token_email ?? '').trim().toLowerCase();
        if (curEmail !== switchedToEmail) {
          externalConflictPaths.push(cliPath);
          warnings.push(`${cliPath}: skipped restore due to external CLI credential change`);
          continue;
        }
        await writeCli(cliPath, payloadWithNl);
        syncedPaths.push(cliPath);
      } catch (error) {
        retryableSnapshots.push({
          path: cliPath,
          existedBefore: true,
          before: payloadWithNl,
          afterEmail: switchedToEmail,
        });
        warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
      }
    }
    return { syncedPaths, warnings, retryableSnapshots, externalConflictPaths };
  } else {
    return { syncedPaths: [], warnings: [], retryableSnapshots: [], externalConflictPaths: [] };
  }

  const syncedPaths: string[] = [];
  const warnings: string[] = [];
  const retryableSnapshots: CliSnapshot[] = [];
  const externalConflictPaths: string[] = [];
  for (const snap of snapshots) {
    const canonicalPath = snap && typeof snap.path === 'string'
      ? resolveAllowedCliCredentialPath(ctx, snap.path)
      : null;
    if (!canonicalPath) {
      const badPath = typeof snap?.path === 'string' ? snap.path : '<invalid>';
      externalConflictPaths.push(badPath);
      warnings.push(`${badPath}: skipped restore (disallowed CLI credential path)`);
      continue;
    }
    if (!snap.existedBefore || snap.before === null || snap.before === '[REDACTED_CLI]') continue;
    try {
      const info = await lstat(canonicalPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null;
        throw err;
      });
      if (!info) {
        if (snap.deletedAfter) {
          await writeCli(canonicalPath, snap.before);
          syncedPaths.push(canonicalPath);
          continue;
        }
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped restore (file missing)`);
        continue;
      }
      if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) {
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped non-regular or non-user file`);
        continue;
      }
      const current = await readFile(canonicalPath, 'utf8');
      if (current === snap.before) {
        syncedPaths.push(canonicalPath);
        continue;
      }
      const matchesAfterDigest = Boolean(snap.afterDigest && verifySecretDigest(current, snap.afterDigest));
      let matchesSameAccountRefresh = false;
      if (!matchesAfterDigest && snap.afterEmail) {
        const parsed = tryParseJsonRecord(current);
        const parsedToken = parsed?.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
          ? parsed.token as Record<string, unknown>
          : null;
        const curEmail = parsedToken?.email ?? parsed?.id_token_email;
        const curRefresh = parsedToken?.refresh_token;
        if (
          typeof curEmail === 'string' &&
          curEmail.toLowerCase() === snap.afterEmail.toLowerCase() &&
          (!snap.afterRefreshDigest || (typeof curRefresh === 'string' && verifySecretDigest(curRefresh, snap.afterRefreshDigest)))
        ) {
          matchesSameAccountRefresh = true;
        }
      }
      if (!matchesAfterDigest && !matchesSameAccountRefresh) {
        externalConflictPaths.push(canonicalPath);
        warnings.push(`${canonicalPath}: skipped restore due to external CLI credential change`);
        continue;
      }
      await writeCli(canonicalPath, snap.before);
      syncedPaths.push(canonicalPath);
    } catch (error) {
      retryableSnapshots.push(snap);
      warnings.push(sanitizeError((error as Error)?.message ?? String(error)));
    }
  }
  return { syncedPaths, warnings, retryableSnapshots, externalConflictPaths };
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
