/**
 * AccountSwitchService 核心编排：四阶段原子切号（prepare / apply / commit / finalize）与可验证事务回滚。
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { warnThrottled } from '../diag-log.js';
import { bt } from '../i18n.js';
import { atomicJson, atomicText } from '../files.js';
import { ReentrantMutex } from '../mutex.js';
import { withProcessLease } from '../process-lock.js';
import { type ApplicationChannel, type ApplicationTarget, applicationTarget } from '../application-target.js';
import type { AntigravityProcessClassification } from '../antigravity-processes.js';
import { unlinkWithRetry } from '../platform/index.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  SystemKeychainAdapter,
  buildGoOauthPayload,
  isUnifiedOauthAccount,
  type KeychainAdapter,
} from '../account-keychain.js';
import type { AccountsManager } from './manager.js';
import type { Account } from './types.js';
import {
  DatabaseTransaction,
  nextRows,
  rowsDigest,
  sha256,
  type CliSnapshot,
  type DatabaseTransactionBackend,
  type Journal,
  type RollbackRecord,
  type Rows,
  type SavedFile,
} from './switch-db.js';
import {
  completedRollbackJournal,
  expiredJournalRecord,
  isNonSensitiveIndexFile,
  pendingCliRollbackJournal,
  resolveManagedFileTarget,
  sanitizeJournalRows,
} from './switch-journal.js';
import {
  archivePreviousJournal,
  assertRegularOwnedFile,
  guardAntigravityStopped,
  isOptionalRegularOwnedFile,
  reconcileRollbackTransaction,
  restoreCliSnapshots,
  restoreManagedFilesAndKeychain,
  snapshotExistingCliCredentials,
  syncExistingCliCredentials,
  type SwitchCliReconcileContext,
} from './switch-cli-and-reconcile.js';
import {
  applyKeychainSlotTransition,
  hasRecordedUnifiedSlotState,
  isAllowedRollbackFile,
  isAllowedUnifiedFlagPath,
  planKeychainSlotTransition,
  type UnifiedKeychainRestoreSpec,
} from './switch-slots.js';
import {
  clearRecoveryJournal,
  drainPendingRecoveryPurgesQueue,
  guardAccountDeletionWithRollback,
  preparePendingRecoveryPurgeEntry,
  pruneExpiredRecoveryRecord,
  purgeRecoveryForDeletedAccountRecord,
  readRecoveryInfo,
  type SwitchPurgeContext,
} from './switch-purges.js';

export class AccountSwitchService {
  private keychain: KeychainAdapter;
  private journalPath: string;
  private target: ApplicationTarget;
  private purgeQueueMutex = new ReentrantMutex();
  private preflightTokens = new Map<string, { targetAccountId: string; targetRevision: string; expiresAt: number }>();

  constructor(private manager: AccountsManager, private options: {
    stateDir: string;
    profile: string;
    keychain?: KeychainAdapter;
    channel?: ApplicationChannel;
    target?: ApplicationTarget;
    homeDir?: string;
    geminiDir?: string;
    now?: () => number; // Isolated tests only; never accepted over IPC.
    writeCliText?: (path: string, content: string) => Promise<void>; // Fault injection, never accepted over IPC.
    writeJournal?: (path: string, value: unknown) => Promise<void>; // Fault injection, never accepted over IPC.
    isRunning?: () => Promise<boolean>; // Isolated tests only; never accepted over IPC.
    inspectProcesses?: () => Promise<AntigravityProcessClassification>; // Isolated tests only; never accepted over IPC.
    databaseFactory?: (path: string) => DatabaseTransaction; // Fault injection, never accepted over IPC.
  }) {
    this.keychain = options.keychain ?? new SystemKeychainAdapter();
    this.target = options.target ?? applicationTarget(options.channel ?? 'stable', undefined, { profile: options.profile });
    this.journalPath = join(options.stateDir, 'account-switch-journal-stable.json');
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private computeTargetRevision(acc: Account): string {
    return sha256(JSON.stringify({
      id: acc.id,
      email: acc.email,
      disabled: Boolean(acc.disabled),
      validation_blocked: Boolean(acc.validation_blocked),
      refresh_token: acc.token?.refresh_token ?? '',
      access_token: acc.token?.access_token ?? '',
      expiry_timestamp: acc.token?.expiry_timestamp ?? 0,
      project_id: acc.token?.project_id ?? null,
      unified: isUnifiedOauthAccount(acc),
    }));
  }

  private computeIdentityPin(acc: Account): string {
    return sha256(JSON.stringify({
      id: acc.id,
      email: acc.email,
      disabled: Boolean(acc.disabled),
      validation_blocked: Boolean(acc.validation_blocked),
      refresh_token: acc.token?.refresh_token ?? '',
      project_id: acc.token?.project_id ?? null,
      unified: isUnifiedOauthAccount(acc),
    }));
  }

  private async writeJournalWithRetry(value: unknown, retryTransient = false): Promise<void> {
    const writer = this.options.writeJournal ?? atomicJson;
    if (!retryTransient) {
      await writer(this.journalPath, value);
      return;
    }
    const transientCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);
    const delays = [50, 150];
    for (let attempt = 0; ; attempt++) {
      try {
        await writer(this.journalPath, value);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!code || !transientCodes.has(code) || attempt >= delays.length) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
  }

  async issuePreflightToken(targetAccountId: string): Promise<{ token: string; targetRevision: string; expiresAt: number } | null> {
    const id = targetAccountId.trim();
    if (!id) return null;
    const acc = await this.manager.getAccount(id).catch(() => null);
    if (!acc) return null;
    const now = this.nowMs();
    for (const [key, item] of this.preflightTokens) {
      if (item.expiresAt <= now) this.preflightTokens.delete(key);
    }
    while (this.preflightTokens.size >= 32) {
      const oldest = this.preflightTokens.keys().next().value;
      if (!oldest) break;
      this.preflightTokens.delete(oldest);
    }
    const token = randomUUID();
    const targetRevision = this.computeTargetRevision(acc);
    const expiresAt = now + 5 * 60_000;
    this.preflightTokens.set(token, { targetAccountId: id, targetRevision, expiresAt });
    return { token, targetRevision, expiresAt };
  }

  async consumeAndVerifyPreflightToken(token: string, targetAccountId: string): Promise<void> {
    await this.consumePreflightTokenForSwitch(token, targetAccountId);
  }

  async consumePreflightTokenForSwitch(token: string, targetAccountId: string): Promise<{ identityPin: string }> {
    const trimmed = token.trim();
    const id = targetAccountId.trim();
    const now = this.nowMs();
    const record = trimmed ? this.preflightTokens.get(trimmed) : undefined;
    if (trimmed) this.preflightTokens.delete(trimmed);
    if (!record || record.expiresAt <= now || record.targetAccountId !== id) {
      throw new Error(bt('switch.err.preflight_invalid'));
    }
    const acc = await this.manager.getAccount(id).catch(() => null);
    if (!acc || acc.disabled || acc.validation_blocked) {
      throw new Error(bt('switch.err.preflight_target_changed'));
    }
    if (this.computeTargetRevision(acc) !== record.targetRevision) {
      throw new Error(bt('switch.err.preflight_target_changed'));
    }
    return { identityPin: this.computeIdentityPin(acc) };
  }

  setTarget(target: ApplicationTarget) {
    this.target = target;
    this.options.channel = target.channel;
    this.options.profile = target.profile;
    this.journalPath = join(this.options.stateDir, 'account-switch-journal-stable.json');
  }

  private get rollbackPath() {
    return this.journalPath + '.rollback.json';
  }

  private database(path: string) {
    return this.options.databaseFactory?.(path) ?? new DatabaseTransaction(path);
  }

  private createReconcileContext(): SwitchCliReconcileContext {
    return {
      stateDir: this.options.stateDir,
      getProfile: () => this.options.profile,
      getTarget: () => this.target,
      getJournalPath: () => this.journalPath,
      getRollbackPath: () => this.rollbackPath,
      keychain: this.keychain,
      homeDir: this.options.homeDir,
      geminiDir: this.options.geminiDir,
      writeCliText: this.options.writeCliText,
      isRunning: this.options.isRunning,
      inspectProcesses: this.options.inspectProcesses,
      database: (path) => this.database(path),
      getAccount: (id) => this.manager.getAccount(id),
      invalidateRuntimeCaches: () => { this.manager.invalidateRuntimeCaches?.(); },
    };
  }

  private createPurgeContext(): SwitchPurgeContext {
    return {
      stateDir: this.options.stateDir,
      getJournalPath: () => this.journalPath,
      getRollbackPath: () => this.rollbackPath,
      purgeQueueMutex: this.purgeQueueMutex,
      nowMs: () => this.nowMs(),
      locked: <T>(op: () => Promise<T>) => this.locked(op),
      guardStopped: () => this.guardStopped(),
      reconcileRollback: () => this.reconcileRollback(),
      getAccount: (id) => this.manager.getAccount(id),
    };
  }

  private async syncExistingCliCredentials(
    payloadJson: string | null,
    options?: { targetUnified?: boolean },
  ): Promise<{ syncedPaths: string[]; warnings: string[] }> {
    return syncExistingCliCredentials(this.createReconcileContext(), payloadJson, options);
  }

  private async snapshotExistingCliCredentials(payloadJson: string | null, acc: Account): Promise<CliSnapshot[]> {
    return snapshotExistingCliCredentials(this.createReconcileContext(), payloadJson, acc);
  }

  private async restoreCliSnapshots(snapshots: CliSnapshot[] | undefined, fallbackJournal?: Journal) {
    return restoreCliSnapshots(this.createReconcileContext(), snapshots, fallbackJournal);
  }

  private completedRollback(journal: Journal): Journal {
    return completedRollbackJournal(journal);
  }

  private pendingCliRollback(journal: Journal, retryableSnapshots: CliSnapshot[]): Journal {
    return pendingCliRollbackJournal(journal, retryableSnapshots);
  }

  private expiredJournal(journal: Journal): Journal {
    return expiredJournalRecord(journal, this.nowMs());
  }

  private async reconcileRollback(): Promise<'none' | 'restored' | 'rolled-back' | 'cli-rollback-pending'> {
    return reconcileRollbackTransaction(this.createReconcileContext());
  }

  private async guardStopped(): Promise<void> {
    return guardAntigravityStopped(this.createReconcileContext());
  }

  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const path = join(this.options.stateDir, 'account-switch.lock');
    return withProcessLease(
      path,
      () => this.manager.runExclusive(operation),
      { timeoutMs: 0, busyMessage: bt('switch.err.busy') }
    );
  }

  private async restoreFiles(
    files: SavedFile[],
    keychainBefore: string | null,
    keychainAfter: string,
    keychainAfterDigest?: string,
    unifiedSpec?: UnifiedKeychainRestoreSpec,
  ) {
    return restoreManagedFilesAndKeychain(
      this.keychain,
      files,
      keychainBefore,
      keychainAfter,
      keychainAfterDigest,
      unifiedSpec,
      this.createReconcileContext(),
    );
  }

  async switchAccount(id: string, target = 'all', options?: { expectedIdentityPin?: string }) {
    if (!['all', 'app'].includes(target)) throw new Error(bt('switch.err.desktop_only'));
    return this.locked(async () => {
      await this.guardStopped();
      await this.reconcileRollback();
      let previous: Journal | undefined;
      try {
        previous = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(bt('switch.err.journal_unreadable'));
      }
      if (previous && !['complete', 'rolled-back', 'cleared', 'expired'].includes(previous.status)) {
        throw new Error(bt('switch.err.previous_incomplete'));
      }
      const acc = await this.manager.getAccount(id);
      if (!acc || acc.disabled || acc.validation_blocked) throw new Error(bt('switch.err.account_unavailable'));
      if (options?.expectedIdentityPin && this.computeIdentityPin(acc) !== options.expectedIdentityPin) {
        throw new Error(bt('switch.err.preflight_target_changed'));
      }
      if (!acc.token?.refresh_token) throw new Error(bt('switch.err.refresh_credentials_first'));
      // Best-effort harvest of outgoing account's fresher local session token before overwriting host credentials.
      const preHarvestIndex = await this.manager.loadIndex().catch(() => null);
      const outgoingId = preHarvestIndex?.current_account_id;
      if (outgoingId && outgoingId !== id && typeof this.manager.harvestTokenForAccountId === 'function') {
        await this.manager.harvestTokenForAccountId(outgoingId, {
          keychain: this.keychain,
          homeDir: this.options.homeDir,
          profileDir: this.options.profile,
        }).catch((error) => {
          warnThrottled('account-switch', 'pre-switch token harvest failed', error);
        });
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await isOptionalRegularOwnedFile(db);
      const transaction = hasDb ? this.database(db) : undefined;
      let journal: Journal | undefined;
      let committed = false;
      let commitAttempted = false;
      let transactionClosed = false;
      const finalizeCommittedSwitch = async (
        activeJournal: Journal,
        activeAfter: Rows,
        activeFilesWithDigest: SavedFile[],
        activeCliPayload: ReturnType<typeof buildGoOauthPayload>,
      ) => {
        this.manager.invalidateRuntimeCaches?.();
        await this.manager.recordAutoSwitchChoice(acc.id).catch((error) => {
          warnThrottled('account-switch', 'record auto-switch choice failed', error);
        });
        // P1-03: 先执行同源 agy CLI 凭据同步，再将事务日志置为 complete，防止中途中断导致终态失真。
        const cliSync = await this.syncExistingCliCredentials(activeCliPayload, {
          targetUnified: isUnifiedOauthAccount(acc),
        });
        await this.writeJournalWithRetry({
          ...activeJournal,
          status: 'complete',
          after: sanitizeJournalRows(activeAfter),
          keychainAfter: activeJournal.legacyKeychainUntouched ? '' : '[REDACTED]',
          ...(activeJournal.unifiedKeychainAfter !== undefined
            ? { unifiedKeychainAfter: activeJournal.unifiedKeychainAfter !== null ? '[REDACTED]' : null }
            : {}),
          files: activeFilesWithDigest.map(f => ({
            path: f.path,
            before: f.before,
            after: !isNonSensitiveIndexFile(f.path) ? '[REDACTED_ACCOUNT]' : f.after,
            afterDigest: f.afterDigest,
          })),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        }, true);
        return {
          switchedTo: acc.email,
          message: bt('switch.msg.switched'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      };
      let switchAfter: Rows = {};
      let switchFilesWithDigest: SavedFile[] = [];
      let switchCliPayload: ReturnType<typeof buildGoOauthPayload> | undefined;
      try {
        let before: Rows = {};
        let after: Rows = {};
        if (transaction) {
          await transaction.begin();
          before = await transaction.rows();
          after = nextRows(before, acc);
        }
        switchAfter = after;
        const index = await this.manager.loadIndex();
        const stamp = Math.floor(Date.now() / 1000);
        const accountNext = { ...acc, last_used: stamp };
        const indexNext = {
          ...index,
          current_account_id: id,
          current_target_ide: 'app',
          accounts: index.accounts.map(a => a.id === id ? { ...a, last_used: stamp } : a),
        };
        const files: SavedFile[] = [];
        const snapshot = async (path: string, value: unknown) => {
          await assertRegularOwnedFile(path);
          files.push({ path, before: await readFile(path, 'utf8'), after: JSON.stringify(value, null, 2) + '\n' });
        };
        await snapshot(join(this.options.stateDir, 'accounts', `${id}.json`), accountNext);
        await snapshot(join(this.options.stateDir, 'accounts.json'), indexNext);
        const slotPlan = await planKeychainSlotTransition(this.createReconcileContext(), this.keychain, acc);
        const afterDigest = rowsDigest(after);
        const filesWithDigest: SavedFile[] = files.map(f => ({ ...f, afterDigest: sha256(f.after) }));
        switchFilesWithDigest = filesWithDigest;
        const cliPayload = buildGoOauthPayload(acc);
        switchCliPayload = cliPayload;
        const cliSnapshots = await this.snapshotExistingCliCredentials(cliPayload, acc);
        const preparedJournal: Journal = {
          version: 1,
          status: 'pending',
          before,
          after,
          afterDigest,
          files: filesWithDigest,
          cliSnapshots,
          keychainBefore: slotPlan.keychainBefore,
          keychainAfter: slotPlan.keychainAfter,
          ...(slotPlan.keychainAfterDigest ? { keychainAfterDigest: slotPlan.keychainAfterDigest } : {}),
          ...(slotPlan.hasUnifiedTransition ? {
            keychainSlot: slotPlan.targetUnified ? 'unified' : 'legacy',
            ...(slotPlan.legacyKeychainUntouched ? { legacyKeychainUntouched: true } : {}),
            unifiedKeychainBefore: slotPlan.unifiedKeychainBefore,
            unifiedKeychainAfter: slotPlan.unifiedKeychainAfter,
            ...(slotPlan.unifiedKeychainAfterDigest ? { unifiedKeychainAfterDigest: slotPlan.unifiedKeychainAfterDigest } : {}),
            ...(slotPlan.unifiedFlagSnapshots.length ? { unifiedFlagSnapshots: slotPlan.unifiedFlagSnapshots } : {}),
          } : {}),
          at: new Date().toISOString(),
        };
        if (previous) await archivePreviousJournal(this.options.stateDir, previous);
        await atomicJson(this.journalPath, preparedJournal);
        journal = preparedJournal;
        await this.guardStopped();
        if (transaction) await transaction.replace(after);
        await applyKeychainSlotTransition(this.keychain, slotPlan);
        for (const file of files) {
          if (await readFile(file.path, 'utf8') !== file.before) throw new Error(bt('switch.err.record_changed_retry'));
          await atomicText(file.path, file.after);
        }
        await this.guardStopped();
        if (transaction) {
          commitAttempted = true;
          await transaction.finish(true);
        }
        committed = true;
        return await finalizeCommittedSwitch(journal, after, filesWithDigest, cliPayload);
      } catch (error) {
        if (!committed) {
          if (commitAttempted && transaction && journal) {
            await transaction.close().catch(() => {});
            transactionClosed = true;
            let outcome: 'committed' | 'uncommitted' | 'ambiguous' = 'ambiguous';
            let verifyTx: DatabaseTransactionBackend | undefined;
            try {
              verifyTx = this.database(db);
              await verifyTx.begin();
              const observedRows = await verifyTx.rows();
              await verifyTx.finish(false).catch(() => {});
              const observedDigest = rowsDigest(observedRows);
              const beforeDigest = rowsDigest(journal.before);
              const targetAfterDigest = journal.afterDigest ?? rowsDigest(journal.after);
              if (observedDigest === targetAfterDigest && observedDigest !== beforeDigest) {
                outcome = 'committed';
              } else if (observedDigest === beforeDigest && observedDigest !== targetAfterDigest) {
                outcome = 'uncommitted';
              } else if (observedDigest === targetAfterDigest && observedDigest === beforeDigest) {
                // Database rows were identical before/after switch; files and keychain are already on after.
                outcome = 'committed';
              }
            } catch (verifyError) {
              warnThrottled('account-switch', 'post-commit state verification failed', verifyError);
              outcome = 'ambiguous';
            } finally {
              await verifyTx?.close().catch(() => {});
            }
            if (outcome === 'committed') {
              committed = true;
              try {
                return await finalizeCommittedSwitch(journal, switchAfter, switchFilesWithDigest, switchCliPayload!);
              } catch (finalizeError) {
                warnThrottled('account-switch', 'finalize committed switch failed', finalizeError);
                throw new Error(bt('switch.err.committed_journal_unsaved'));
              }
            }
            if (outcome === 'ambiguous') {
              // Preserve pending journal and recovery material without rolling back files/keychain blindly.
              throw new Error(bt('switch.err.restore_blocked'));
            }
          } else {
            await transaction?.finish(false).catch((rollbackError) => {
              warnThrottled('account-switch', 'abort uncommitted db transaction failed', rollbackError);
            });
          }
          if (journal) {
            try {
              await this.restoreFiles(
                journal.files,
                journal.keychainBefore,
                journal.keychainAfter,
                journal.keychainAfterDigest,
                journal,
              );
              await atomicJson(this.journalPath, this.completedRollback(journal));
            } catch (restoreError) {
              warnThrottled('account-switch', 'restore switch files/keychain failed', restoreError);
              throw new Error(bt('switch.err.restore_blocked'));
            }
          }
          throw new Error(error instanceof Error ? error.message : bt('switch.err.switch_failed_restored'));
        }
        throw new Error(bt('switch.err.committed_journal_unsaved'));
      } finally {
        if (!transactionClosed) await transaction?.close();
      }
    });
  }

  async pruneExpiredRecovery(): Promise<{ pruned: boolean }> {
    return pruneExpiredRecoveryRecord(this.createPurgeContext());
  }

  async recoveryInfo() {
    return readRecoveryInfo(this.createPurgeContext());
  }

  async clearRecovery(expectedDigest: string) {
    return clearRecoveryJournal(this.createPurgeContext(), expectedDigest);
  }

  async guardAccountDeletion(id: string): Promise<void> {
    return guardAccountDeletionWithRollback(this.createPurgeContext(), id);
  }

  /**
   * BD-08: Runs account deletion guard + recovery-purge preparation + account removal
   * under the same exclusive switch/accounts lock scope so cross-process CLI operations
   * cannot interleave between `guardAccountDeletion` and `deleteAccount`.
   */
  async runAccountDeletionExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.locked(operation);
  }

  async preparePendingRecoveryPurge(
    target: { id: string; email?: string | null },
    options?: { writeQueue?: (path: string, value: unknown) => Promise<void> },
  ): Promise<void> {
    return preparePendingRecoveryPurgeEntry(this.createPurgeContext(), target, options);
  }

  async purgeRecoveryForDeletedAccount(
    target: { id: string; email?: string | null },
    options?: {
      persistOnFailure?: boolean;
      writeJournal?: (path: string, value: unknown) => Promise<void>;
      writeQueue?: (path: string, value: unknown) => Promise<void>;
    },
  ) {
    return purgeRecoveryForDeletedAccountRecord(this.createPurgeContext(), target, options);
  }

  async drainPendingRecoveryPurges(options?: {
    writeJournal?: (path: string, value: unknown) => Promise<void>;
  }): Promise<{ processed: number; cleared: number; remaining: number }> {
    return drainPendingRecoveryPurgesQueue(this.createPurgeContext(), options);
  }

  async rollback() {
    const result = await this.locked(async () => {
      await this.guardStopped();
      const reconcileOutcome = await this.reconcileRollback();
      if (reconcileOutcome === 'rolled-back') return { message: bt('switch.msg.interrupted_restored') };
      if (reconcileOutcome === 'cli-rollback-pending') {
        const latest = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
        const pendingCount = latest.cliSnapshots?.length ?? 1;
        return {
          message: bt('switch.msg.restored_cli_pending', { count: pendingCount }),
          partial: true,
          cliPending: pendingCount,
          ...(latest.cliSyncedPaths?.length ? { cliSynced: latest.cliSyncedPaths.length } : {}),
          ...(latest.cliWarnings?.length ? { cliWarnings: latest.cliWarnings } : {}),
        };
      }
      const journal = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
      if (journal.status === 'rolled-back') throw new Error(bt('switch.err.already_rolled_back'));
      if (journal.status === 'cleared') throw new Error(bt('switch.err.already_cleared'));
      if (journal.status === 'expired') throw new Error(bt('switch.err.expired_7d'));
      if (journal.status === 'cli-rollback-pending') {
        // S01: Desktop was already rolled back; retry only the pending agy CLI snapshot writes.
        const cliSync = await this.restoreCliSnapshots(journal.cliSnapshots, journal);
        if (cliSync.retryableSnapshots.length > 0) {
          await atomicJson(this.journalPath, {
            ...this.pendingCliRollback(journal, cliSync.retryableSnapshots),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
          return {
            message: bt('switch.msg.restored_cli_pending', { count: cliSync.retryableSnapshots.length }),
            partial: true,
            cliPending: cliSync.retryableSnapshots.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        await atomicJson(this.journalPath, {
          ...this.completedRollback(journal),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        if (cliSync.externalConflictPaths.length > 0) {
          return {
            message: bt('switch.msg.restored_cli_external_changed'),
            partial: true,
            cliExternalConflicts: cliSync.externalConflictPaths.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        return {
          message: bt('switch.msg.restored_previous'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      }
      if (journal.status === 'complete' && (!Number.isFinite(Date.parse(journal.at)) || this.nowMs() - Date.parse(journal.at) > 7 * 86400000)) {
        await atomicJson(this.journalPath, this.expiredJournal(journal));
        throw new Error(bt('switch.err.expired_7d'));
      }
      const reconcileCtx = this.createReconcileContext();
      const hasInvalidUnifiedFlags = Boolean(
        journal.unifiedFlagSnapshots !== undefined && (
          !Array.isArray(journal.unifiedFlagSnapshots) ||
          journal.unifiedFlagSnapshots.some(flag =>
            !flag || typeof flag.path !== 'string' || !isAllowedUnifiedFlagPath(reconcileCtx, flag.path)
          )
        )
      );
      if (
        !Array.isArray(journal.files) ||
        journal.files.some(f => !f || typeof f.path !== 'string' || !isAllowedRollbackFile(this.options.stateDir, f.path)) ||
        hasInvalidUnifiedFlags
      ) {
        throw new Error(bt('switch.err.rollback_identity'));
      }
      const db = join(this.options.profile, 'User', 'globalStorage', 'state.vscdb');
      const hasDb = await isOptionalRegularOwnedFile(db);
      const transaction = hasDb ? this.database(db) : undefined;
      let record: RollbackRecord | undefined;
      try {
        let rows: Rows = {};
        if (transaction) {
          await transaction.begin();
          rows = await transaction.rows();
          const currentCanonical = JSON.stringify(Object.entries(rows).sort());
          const beforeCanonical = JSON.stringify(Object.entries(journal.before).sort());
          const matchesBefore = currentCanonical === beforeCanonical;
          const currentDigest = rowsDigest(rows);
          const matchesAfterDigest = journal.afterDigest ? currentDigest === journal.afterDigest : false;
          const matchesAfterRows = journal.after ? currentCanonical === JSON.stringify(Object.entries(journal.after).sort()) : false;
          if (!matchesBefore && !matchesAfterDigest && !matchesAfterRows) {
            throw new Error(bt('switch.err.db_changed_abort_rollback'));
          }
        } else {
          if (Object.keys(journal.before || {}).length > 0) throw new Error(bt('switch.err.db_changed_abort_rollback'));
        }
        const snapshots: SavedFile[] = [];
        for (const file of journal.files) {
          await assertRegularOwnedFile(file.path);
          const current = await readFile(file.path, 'utf8');
          const resolved = resolveManagedFileTarget(file, current, 'before');
          if (resolved === null) throw new Error(bt('switch.err.files_changed_after'));
          snapshots.push({ path: file.path, before: current, after: resolved });
        }
        const hasUnifiedState = hasRecordedUnifiedSlotState(journal);
        record = {
          version: 1,
          phase: 'prepared',
          databasePath: db,
          hadDatabase: hasDb,
          rowsBefore: rows,
          rowsAfter: journal.before,
          files: snapshots,
          ...(journal.cliSnapshots ? { cliSnapshots: journal.cliSnapshots } : {}),
          keychainBefore: journal.legacyKeychainUntouched
            ? null
            : await this.keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY),
          keychainAfter: journal.legacyKeychainUntouched ? null : journal.keychainBefore,
          ...(hasUnifiedState ? {
            ...(journal.legacyKeychainUntouched ? { legacyKeychainUntouched: true } : {}),
            unifiedKeychainBefore: await this.keychain.readPassword(
              ANTIGRAVITY_KEYCHAIN_SERVICE,
              ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
            ),
            unifiedKeychainAfter: journal.unifiedKeychainBefore ?? null,
            ...(journal.unifiedFlagSnapshots ? { unifiedFlagSnapshots: journal.unifiedFlagSnapshots } : {}),
          } : {}),
          originalJournal: journal,
        };
        await atomicJson(this.rollbackPath, record);
        await atomicJson(this.journalPath, { ...journal, status: 'rolling-back' });
        await this.restoreFiles(
          journal.files,
          journal.keychainBefore,
          journal.keychainAfter,
          journal.keychainAfterDigest,
          journal,
        );
        if (transaction) await transaction.replace(journal.before);
        await this.guardStopped();
        if (transaction) await transaction.finish(true);
        this.manager.invalidateRuntimeCaches?.();
        record.phase = 'committed';
        await atomicJson(this.rollbackPath, record);
        // P1-03 & S01: 先恢复同源 agy CLI 凭据快照；若遭遇可重试写入错误则落盘 cli-rollback-pending 保留待重试快照，绝不提前标记已撤销。
        const cliSync = await this.restoreCliSnapshots(journal.cliSnapshots, journal);
        if (cliSync.retryableSnapshots.length > 0) {
          await atomicJson(this.journalPath, {
            ...this.pendingCliRollback(journal, cliSync.retryableSnapshots),
            ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          });
          await unlinkWithRetry(this.rollbackPath);
          return {
            message: bt('switch.msg.restored_cli_pending', { count: cliSync.retryableSnapshots.length }),
            partial: true,
            cliPending: cliSync.retryableSnapshots.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        await atomicJson(this.journalPath, {
          ...this.completedRollback(journal),
          ...(cliSync.syncedPaths.length ? { cliSyncedPaths: cliSync.syncedPaths } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        });
        await unlinkWithRetry(this.rollbackPath);
        if (cliSync.externalConflictPaths.length > 0) {
          return {
            message: bt('switch.msg.restored_cli_external_changed'),
            partial: true,
            cliExternalConflicts: cliSync.externalConflictPaths.length,
            ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
            ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
          };
        }
        return {
          message: bt('switch.msg.restored_previous'),
          ...(cliSync.syncedPaths.length ? { cliSynced: cliSync.syncedPaths.length } : {}),
          ...(cliSync.warnings.length ? { cliWarnings: cliSync.warnings } : {}),
        };
      } catch (error) {
        await transaction?.finish(false).catch((rollbackError) => {
          warnThrottled('account-switch', 'abort undo db transaction failed', rollbackError);
        });
        await transaction?.close();
        if (record) {
          try {
            const reconcileOutcome = await this.reconcileRollback();
            if (reconcileOutcome === 'rolled-back') {
              return { message: bt('switch.msg.restored_previous') };
            }
            if (reconcileOutcome === 'cli-rollback-pending') {
              const latest = JSON.parse(await readFile(this.journalPath, 'utf8')) as Journal;
              const pendingCount = latest.cliSnapshots?.length ?? 1;
              return {
                message: bt('switch.msg.restored_cli_pending', { count: pendingCount }),
                partial: true,
                cliPending: pendingCount,
                ...(latest.cliSyncedPaths?.length ? { cliSynced: latest.cliSyncedPaths.length } : {}),
                ...(latest.cliWarnings?.length ? { cliWarnings: latest.cliWarnings } : {}),
              };
            }
          } catch (reconcileError) {
            warnThrottled('account-switch', 'reconcile rollback failed', reconcileError);
            throw new Error(bt('switch.err.rollback_blocked'));
          }
        }
        throw error;
      } finally {
        await transaction?.close();
      }
    });
    await this.drainPendingRecoveryPurges().catch((error) => {
      warnThrottled('account-switch', 'drain pending recovery purges failed', error);
    });
    return result;
  }
}
