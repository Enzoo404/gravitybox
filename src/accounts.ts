import { applicationTarget, type ApplicationTarget } from './application-target.js';
import { bt } from './i18n.js';
import { resolveOutboundFetch } from './proxy.js';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { atomicJson, commitAccountAndIndex, recoverAccountCommit, commitFileSet, recoverFileSet, sanitizeError } from './files.js';
import { ReentrantMutex } from './mutex.js';
import { validateAccountPolicy } from './account-policy.js';
import { withProcessLease } from './process-lock.js';
import {
  ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeUserStatusEmail,
} from './upstream/state-vscdb-schema.js';
import {
  MockKeychainAdapter,
  SystemKeychainAdapter,
  WindowsCredentialManagerAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  syncAccountToKeychain,
  type KeychainAdapter,
  type KeychainPayloadEncoding,
} from './account-keychain.js';
import {
  defaultGravityBoxStateDir,
  isOwnedByCurrentUser,
  pathsEqual,
  unlinkWithRetry,
} from './platform/index.js';
import {
  readLocalSessionCredentialsFromHost,
  type LocalSessionIdentityConflict,
} from './account-session-reader.js';
import {
  importAccountsFromJsonWithHost,
  importAccountsFromLocalScanWithHost,
  exportAccountsBackupWithHost,
  readSafeLocalFile,
  type AccountBackupHost,
  type LocalAccountScanImportResult,
} from './account-backup.js';
import {
  CloudQuotaAuthorityError,
  clearLiveEndpointCache,
  cloudOriginFromCommand,
  cloudProviderContextFromCommand,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  localRpcFetch,
  mergeSubscriptionTier,
  probeLiveLanguageServerOnce,
  readAntigravityStateDb,
  validCachedCloudProviderContext,
  type CloudProviderContext,
} from './account-probe.js';
import {
  applyFamilyWindows,
  familyWindowsFromGroups,
  mergeGroupsWithPrevious,
  mergeModelsWithPrevious,
  normalizeStoredGroups,
  resolveQuotaStaleSeconds,
} from './quota.js';
import {
  CodedAccountError,
  MISSING_OAUTH_CLIENT_PATTERN,
  accountCredentialReadiness,
  accountErrorCode,
  buildAccountQuotaOverview,
  cleanAndLocalizeRefreshError,
  computeAccountRemaining,
  computeAccountRevision,
  computeStandbyRefreshStatus,
  evaluateStandbyCandidate,
  familyLabel,
  formatResetCountdown,
  fuseQuotaData,
  generateDeviceProfile,
  groupToQuotaGroup,
  hasExpiredQuotaWindow,
  localizeStoredQuotaError,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  parseExplicitExpiryTimestamp,
  pickNextReset,
  projectAccountForIpc,
  quotaSnapshotForRevision,
  refreshResetDescription,
  resolveEffectiveMonitoredModel,
  sanitizeJsonString,
  subscriptionTierRank,
  type Account,
  type AccountErrorCode,
  type AccountIndex,
  type AccountSummary,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type DeviceProfile,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
  type QuotaOverview,
  type QuotaOverviewWindowStatus,
  type QuotaRefreshState,
  type StandbyCandidateEvaluation,
  type StandbyRefreshMode,
  type StandbyRefreshStatus,
  type TokenData,
} from './account-quota.js';
import {
  getGoogleClientId,
  getGoogleClientSecret,
} from './account-cloud.js';

export {
  MockKeychainAdapter,
  SystemKeychainAdapter,
  WindowsCredentialManagerAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  syncAccountToKeychain,
  type KeychainAdapter,
  type KeychainPayloadEncoding,
  CloudQuotaAuthorityError,
  cloudOriginFromCommand,
  cloudProviderContextFromCommand,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  localRpcFetch,
  mergeSubscriptionTier,
  validCachedCloudProviderContext,
  type CloudProviderContext,
  accountCredentialReadiness,
  accountErrorCode,
  cleanAndLocalizeRefreshError,
  CodedAccountError,
  computeAccountRevision,
  computeStandbyRefreshStatus,
  evaluateStandbyCandidate,
  familyLabel,
  formatResetCountdown,
  generateDeviceProfile,
  localizeStoredQuotaError,
  type AccountErrorCode,
  groupToQuotaGroup,
  hasExpiredQuotaWindow,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  pickNextReset,
  projectAccountForIpc,
  quotaSnapshotForRevision,
  refreshResetDescription,
  resolveEffectiveMonitoredModel,
  resolveQuotaStaleSeconds,
  sanitizeJsonString,
  type Account,
  type AccountIndex,
  type AccountSummary,
  type AutoSwitchConfig,
  type AutoSwitchStrategy,
  type DeviceProfile,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type QuotaBucket,
  type QuotaData,
  type QuotaGroup,
  type QuotaOverview,
  type QuotaOverviewWindowStatus,
  type QuotaRefreshState,
  type StandbyCandidateEvaluation,
  type StandbyRefreshMode,
  type StandbyRefreshStatus,
  type TokenData,
  getGoogleClientId,
  getGoogleClientSecret,
};

class AutoRefreshCancelledError extends Error {
  constructor() {
    super('auto refresh cancelled');
    this.name = 'AutoRefreshCancelledError';
  }
}

export interface LiveQuotaObservedEvent {
  accountId?: string | null;
  accountEmail?: string | null;
  subscriptionTier?: string | null;
  environmentKind: 'local' | 'ssh';
  environmentId?: string | null;
  quota: QuotaData;
  nowMs?: number;
}

export class AccountsManager {
  private target: ApplicationTarget;
  private accountsDir: string;
  private indexPath: string;
  private autoSwitchPath: string;
  private tombstonesPath: string;
  private reconciled = false;
  private dirReadyPromise: Promise<void> | null = null;
  private inFlightRefreshes = new Map<string, { promise: Promise<Account>; hasExternalCancellation: boolean; signal?: AbortSignal; shouldContinue?: () => boolean }>();
  private mutex = new ReentrantMutex();
  private liveProbeCache: { status: LiveLanguageServerStatus; expiresAt: number } | null = null;
  private identityProbeCache: { status: LiveLanguageServerStatus; expiresAt: number } | null = null;
  private runtimeCacheEpoch = 0;
  private liveProbeGeneration = 0;
  private inFlightProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private inFlightIdentityProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private inFlightForceProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private probeLiveOnceOverride?: typeof probeLiveLanguageServerOnce;
  private indexCache: { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number; index: AccountIndex } | null = null;
  private configStaleCache: { raw: string; refreshMinutes: number; staleSeconds: number } | null = null;
  private accountCache = new Map<string, { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number; account: Account; digest: string; revision: string }>();
  private accountFileDigests = new WeakMap<Account, string>();
  private refreshSaveMeta = new WeakMap<Account, { expectedRefreshToken: string; isRefreshUpdate: boolean }>();
  private onLiveQuotaObserved?: (event: LiveQuotaObservedEvent) => void;

  public setOnLiveQuotaObserved(listener?: (event: LiveQuotaObservedEvent) => void): void {
    this.onLiveQuotaObserved = listener;
  }

  private emitLiveQuotaObserved(event: LiveQuotaObservedEvent): void {
    if (!this.onLiveQuotaObserved) return;
    try {
      this.onLiveQuotaObserved(event);
    } catch {
      // 观测钩子异常绝不干扰配额刷新与账号管理主流程
    }
  }

  private async withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    return this.mutex.run(() => withProcessLease(join(this.stateDir, 'accounts-write.lock'), action), { label: 'AccountsManager.writeLock' });
  }

  public async runExclusive<T>(action: () => Promise<T>): Promise<T> {
    return this.withWriteLock(action);
  }

  constructor(private stateDir: string, options: { providerContext?: CloudProviderContext; target?: ApplicationTarget; probeLiveOnce?: typeof probeLiveLanguageServerOnce } = {}) {
    this.target = options.target ?? applicationTarget();
    this.probeLiveOnceOverride = options.probeLiveOnce;
    this.accountsDir = join(stateDir, 'accounts');
    this.indexPath = join(stateDir, 'accounts.json');
    this.autoSwitchPath = join(stateDir, 'auto_switch.json');
    this.tombstonesPath = join(stateDir, 'accounts-deleted.json');
  }

  public invalidateRuntimeCaches(): void {
    this.runtimeCacheEpoch += 1;
    this.liveProbeCache = null;
    this.identityProbeCache = null;
    clearLiveEndpointCache();
    this.desktopEmailCache = null;
    this.vscdbEmailCache = null;
    this.indexCache = null;
    this.configStaleCache = null;
    this.accountCache.clear();
  }

  public getConfiguredQuotaRefreshMinutes(): number {
    return this.readConfiguredQuotaRefreshSettings().refreshMinutes;
  }

  public getConfiguredQuotaStaleSeconds(): number {
    return this.readConfiguredQuotaRefreshSettings().staleSeconds;
  }

  private readConfiguredQuotaRefreshSettings(): { refreshMinutes: number; staleSeconds: number } {
    const configPath = join(this.stateDir, 'config.json');
    try {
      const raw = readFileSync(configPath, 'utf8');
      if (this.configStaleCache && this.configStaleCache.raw === raw) {
        return this.configStaleCache;
      }
      const parsed = JSON.parse(raw);
      const rawMins = typeof parsed?.quotaRefreshMinutes === 'number' && Number.isFinite(parsed.quotaRefreshMinutes)
        ? Math.floor(parsed.quotaRefreshMinutes)
        : 0;
      const staleSeconds = resolveQuotaStaleSeconds(rawMins);
      const next = { raw, refreshMinutes: rawMins, staleSeconds };
      this.configStaleCache = next;
      return next;
    } catch {
      this.configStaleCache = null;
      return { refreshMinutes: 0, staleSeconds: 900 };
    }
  }

  public setTarget(target: ApplicationTarget): void {
    if (this.target.channel !== target.channel || this.target.appPath !== target.appPath) {
      this.invalidateRuntimeCaches();
      this.inFlightProbe = null;
      this.inFlightForceProbe = null;
    }
    this.target = target;
  }

  public getTarget(): ApplicationTarget {
    return this.target;
  }

  /**
   * 删除标记（tombstone）：账号删除成功后记录 id+email。
   * 作用：崩溃/外部同步/异常残留把账号文件写回目录时，reconcile 不得把它当成“孤儿文件自愈”复活。
   * 仅在文件确实不存在（ENOENT）时返回空数组；任何 I/O 或解析错误均上抛以阻止复活已删账号。
   */
  private async loadTombstones(): Promise<{ id: string; email: string; at: number }[]> {
    let raw: string;
    try {
      raw = await readFile(this.tombstonesPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Invalid accounts-deleted.json format');
    }
    return parsed.filter((item: any) => item && typeof item.id === 'string' && typeof item.email === 'string');
  }

  async init(): Promise<void> {
    if (!this.dirReadyPromise) {
      this.dirReadyPromise = mkdir(this.accountsDir, { recursive: true, mode: 0o700 }).then(() => undefined).catch(err => {
        this.dirReadyPromise = null;
        throw err;
      });
    }
    await this.dirReadyPromise;
    for (const journalName of ['account-delete-commit.json', 'account-import-commit.json']) {
      const journal = join(this.stateDir, journalName);
      let hasJournal = false;
      try {
        await lstat(journal);
        hasJournal = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (hasJournal) {
        await this.withWriteLock(async () => {
          let changes: { path: string }[];
          try { changes = JSON.parse(await readFile(journal, 'utf8')).changes; }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
          const accountPaths = (await readdir(this.accountsDir)).filter(name => /^[a-zA-Z0-9_-]+\.json$/.test(name)).map(name => join(this.accountsDir, name));
          for (const change of changes ?? []) {
            if (typeof change.path !== 'string') continue;
            const base = basename(change.path.replaceAll('\\', '/'));
            if (/^[a-zA-Z0-9_-]+\.json$/.test(base) && pathsEqual(change.path, join(this.accountsDir, base))) {
              accountPaths.push(change.path);
            }
          }
          await recoverFileSet(journal, [this.indexPath, this.tombstonesPath, ...accountPaths]);
          this.indexCache = null;
          this.accountCache.clear();
          this.reconciled = false;
        });
      }
    }
    if (!this.reconciled) {
      // H-31: Only mark reconciled = true after reconcileIndex actually completes cleanly;
      // use a re-entrancy guard while running so recursive loadIndex() calls don't loop.
      if (!this.reconciling) {
        this.reconciling = true;
        try {
          const ok = await this.reconcileIndex();
          if (ok) this.reconciled = true;
        } catch {
          // Keep reconciled = false so next init() retries once I/O recovers.
        } finally {
          this.reconciling = false;
        }
      }
    }
  }

  private reconciling = false;

  /**
   * accounts/ 是事实来源，accounts.json 只是可重建的索引：进程可能在"账号文件已写、
   * 索引未写"之间崩溃，而 loadIndex() 对语法合法的旧索引不会自动 rebuild，
   * 该账号就会永久不出现在列表里。启动时对齐一次目录与索引即可自愈。
   */
  private async reconcileIndex(): Promise<boolean> {
    const index = await this.loadIndex();
    let rawNames: string[];
    try {
      rawNames = await readdir(this.accountsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        rawNames = [];
      } else {
        // H-31: Directory unreadable (EACCES/EIO) — never rewrite a healthy index to empty.
        return false;
      }
    }
    const names = rawNames.filter(name => name.endsWith('.json'));
    const files = new Set(names.map(name => name.slice(0, -5)));
    const ids = new Set(index.accounts.map(account => account.id));
    let tombstones: { id: string; email: string; at: number }[];
    try {
      tombstones = await this.loadTombstones();
    } catch {
      // H-28: Tombstones unreadable — skip reconciliation so deleted accounts cannot be resurrected.
      return false;
    }
    const tombIds = new Set(tombstones.map(item => item.id));
    const tombEmails = new Set(tombstones.map(item => item.email.toLowerCase()));
    let dirty = files.size !== ids.size;
    if (!dirty) for (const id of files) if (!ids.has(id)) { dirty = true; break; }
    if (!dirty) for (const id of ids) if (!files.has(id)) { dirty = true; break; }
    // 已删除账号的文件重新出现（外部同步/异常残留）时，必须重建索引以清除，不得复活。
    if (!dirty) for (const id of files) if (tombIds.has(id)) { dirty = true; break; }
    if (!dirty) for (const summary of index.accounts) {
      if (tombIds.has(summary.id) || tombEmails.has(String(summary.email || '').toLowerCase())) { dirty = true; break; }
    }
    if (!dirty) {
      for (const summary of index.accounts) {
        let entry;
        try {
          entry = await this.peekAccountEntry(summary.id);
        } catch {
          // Transient single-file read error — do not treat as missing/dirty.
          return false;
        }
        if (!entry) {
          dirty = true;
          break;
        }
        const acc = entry.account;
        if (summary.revision && entry.revision !== summary.revision) {
          dirty = true;
          break;
        }
        if (!summary.revision && (acc.email !== summary.email || acc.name !== summary.name || Boolean(acc.disabled) !== Boolean(summary.disabled))) {
          dirty = true;
          break;
        }
      }
    }
    if (dirty) await this.rebuildIndex();
    return true;
  }

  async loadIndex(): Promise<AccountIndex> {
    await this.init();
    let hasCommitJournal = false;
    try {
      await lstat(`${this.indexPath}.commit.json`);
      hasCommitJournal = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (hasCommitJournal) {
      await this.withWriteLock(() => recoverAccountCommit(this.indexPath));
    }
    try {
      const st = await lstat(this.indexPath);
      if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
        throw new Error('unsafe_index_file');
      }
      if (
        this.indexCache &&
        this.indexCache.dev === st.dev &&
        this.indexCache.ino === st.ino &&
        this.indexCache.mtimeMs === st.mtimeMs &&
        this.indexCache.ctimeMs === st.ctimeMs &&
        this.indexCache.size === st.size
      ) {
        return structuredClone(this.indexCache.index);
      }
      const raw = await readSafeLocalFile(
        this.indexPath,
        10 * 1024 * 1024,
        { dev: st.dev, ino: st.ino },
        { allowFallbackWhenHelperMissing: true }
      );
      const sanitized = sanitizeJsonString(raw);
      if (sanitized.trim()) {
        const parsed = JSON.parse(sanitized);
        if (parsed && Array.isArray(parsed.accounts)) {
          const cleanAccounts = parsed.accounts.map((acc: AccountSummary) => ({
            ...acc,
            quota_refresh_error: acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error) ? null : acc.quota_refresh_error,
            quota: acc.quota ? {
              ...acc.quota,
              subscription_tier: acc.quota.subscription_tier,
            } : acc.quota,
          }));
          const result: AccountIndex = {
            version: '2.0',
            accounts: cleanAccounts,
            current_account_id: parsed.current_account_id ?? null,
            current_target_ide: parsed.current_target_ide ?? null,
            current_ide_account_id: parsed.current_ide_account_id ?? null,
            current_vscode_account_id: parsed.current_vscode_account_id ?? null,
          };
          this.indexCache = { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, index: structuredClone(result) };
          return result;
        }
      }
    } catch {
      // Index missing or corrupted, attempt recovery
    }

    return await this.rebuildIndex();
  }

  async saveIndex(index: AccountIndex): Promise<void> {
    await this.init();
    return this.withWriteLock(async () => {
      await atomicJson(this.indexPath, index);
      this.indexCache = null;
    });
  }

  async rebuildIndex(): Promise<AccountIndex> {
    await this.init();
    return this.withWriteLock(async () => {
      let previous: Partial<AccountIndex> = {};
      try { previous = JSON.parse(await readFile(this.indexPath, 'utf8')); } catch {}
      const previousById = new Map<string, AccountSummary>(
        (Array.isArray(previous.accounts) ? previous.accounts : [])
          .filter((a): a is AccountSummary => Boolean(a && typeof a.id === 'string'))
          .map(a => [a.id, a])
      );
      let files: string[];
      try {
        files = await readdir(this.accountsDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          files = [];
        } else {
          // H-31: Refuse to overwrite accounts.json when accounts/ cannot be enumerated.
          throw error;
        }
      }
      const summaries: AccountSummary[] = [];
      const tombstones = await this.loadTombstones();
      const tombIds = new Set(tombstones.map(item => item.id));
      const tombEmails = new Set(tombstones.map(item => item.email.toLowerCase()));

      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const idFromFile = file.slice(0, -5);
        try {
          const raw = await readSafeLocalFile(
            join(this.accountsDir, file),
            2 * 1024 * 1024,
            undefined,
            { allowFallbackWhenHelperMissing: true }
          );
          const acc = JSON.parse(sanitizeJsonString(raw)) as Account;
          if (acc && acc.id && (tombIds.has(acc.id) || tombEmails.has(String(acc.email || '').toLowerCase()))) {
            // 已删除账号的残留文件：清理而不是复活。
            await unlink(join(this.accountsDir, file)).catch(() => {});
            continue;
          }
          if (acc && acc.id && acc.email) {
            summaries.push({
              id: acc.id,
              email: acc.email,
              name: acc.name,
              disabled: acc.disabled ?? false,
              disabled_reason: acc.disabled_reason,
              disabled_at: acc.disabled_at,
              protected_models: acc.protected_models ?? [],
              created_at: acc.created_at ?? Date.now() / 1000,
              last_used: acc.last_used ?? Date.now() / 1000,
              custom_label: acc.custom_label,
              quota: acc.quota,
              quota_refresh_error: acc.quota_refresh_error,
              quota_refresh_error_code: acc.quota_refresh_error_code ?? null,
              revision: computeAccountRevision(acc),
              quota_last_updated: acc.quota?.last_updated ?? 0,
            });
          }
        } catch (err) {
          // H-31: If a single file suffered a transient read failure (not corrupt JSON), retain its prior summary.
          const isParseError = err instanceof SyntaxError;
          if (!isParseError && previousById.has(idFromFile) && !tombIds.has(idFromFile)) {
            const prevSummary = previousById.get(idFromFile)!;
            if (!tombEmails.has(String(prevSummary.email || '').toLowerCase())) {
              summaries.push(prevSummary);
            }
          }
        }
      }

      // Sort by existing order first, then last_used desc; deduplicate by normalized email (keeping existing index ID first).
      const order = new Map((Array.isArray(previous.accounts) ? previous.accounts : []).map((a, i) => [a.id, i]));
      summaries.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || (b.last_used ?? 0) - (a.last_used ?? 0));
      const seenEmails = new Set<string>();
      const dedupedSummaries: AccountSummary[] = [];
      for (const s of summaries) {
        const emailKey = String(s.email || '').trim().toLowerCase();
        if (emailKey && seenEmails.has(emailKey)) continue;
        if (emailKey) seenEmails.add(emailKey);
        dedupedSummaries.push(s);
      }
      const index: AccountIndex = {
        ...previous,
        version: '2.0',
        accounts: dedupedSummaries,
        current_account_id: dedupedSummaries.some(a => a.id === previous.current_account_id) ? previous.current_account_id! : dedupedSummaries[0]?.id ?? null,
      };
      await atomicJson(this.indexPath, index);
      this.indexCache = null;
      return index;
    });
  }

  private async peekAccountEntry(
    id: string,
    options?: { bypassCache?: boolean },
  ): Promise<{ account: Account; digest: string; revision: string } | null> {
    await this.init();
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
    const filePath = join(this.accountsDir, `${id}.json`);
    try {
      const st = await lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
        throw new Error(bt('accounts.err.corrupt_file'));
      }
      const cached = options?.bypassCache ? undefined : this.accountCache.get(id);
      if (
        cached &&
        cached.dev === st.dev &&
        cached.ino === st.ino &&
        cached.mtimeMs === st.mtimeMs &&
        cached.ctimeMs === st.ctimeMs &&
        cached.size === st.size
      ) {
        return cached;
      }
      const raw = await readSafeLocalFile(
        filePath,
        2 * 1024 * 1024,
        { dev: st.dev, ino: st.ino },
        { allowFallbackWhenHelperMissing: true }
      );
      const acc = JSON.parse(sanitizeJsonString(raw)) as Account;
      if (!acc) return null;
      if (acc.quota_refresh_error && /双周期|dual window/i.test(acc.quota_refresh_error)) {
        acc.quota_refresh_error = null;
      }
      const digest = createHash('sha256').update(raw).digest('hex');
      const revision = computeAccountRevision(acc);
      const entry = { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, account: acc, digest, revision };
      this.accountCache.set(id, entry);
      return entry;
    } catch (error) {
      this.accountCache.delete(id);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(bt('accounts.err.corrupt_file'));
    }
  }

  async getAccount(id: string, options?: { bypassCache?: boolean }): Promise<Account | null> {
    const entry = await this.peekAccountEntry(id, options);
    if (!entry) return null;
    const clone = structuredClone(entry.account);
    this.accountFileDigests.set(clone, entry.digest);
    return clone;
  }

  async saveAccount(
    account: Account,
    options?: {
      expectedRefreshToken?: string;
      expectedFileDigest?: string;
      isRefreshUpdate?: boolean;
      outResult?: { savedAccount?: Account; quotaPreservedFromDisk?: boolean };
    }
  ): Promise<void> {
    if (typeof account?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(account.id)) throw new CodedAccountError('invalid_id', bt('accounts.err.invalid_id'));
    await this.init();

    return this.withWriteLock(async () => {
      const meta = this.refreshSaveMeta.get(account);
      const expectedRefresh = options?.expectedRefreshToken ?? meta?.expectedRefreshToken;
      const isRefreshUpdate = options?.isRefreshUpdate ?? meta?.isRefreshUpdate ?? false;

      const accountPath = join(this.accountsDir, `${account.id}.json`);
      // H-29: Always read directly from disk inside write lock for authoritative conflict & digest checks.
      const diskAccount = await this.getAccount(account.id, { bypassCache: true });
      const expectedFileDigest = options?.expectedFileDigest ?? this.accountFileDigests.get(account);
      const diskDigest = diskAccount ? this.accountFileDigests.get(diskAccount) : undefined;
      if (!isRefreshUpdate && expectedFileDigest && (!diskAccount || expectedFileDigest !== diskDigest)) throw new CodedAccountError('conflict_modified', bt('accounts.err.conflict_modified'));

      if (expectedRefresh !== undefined && diskAccount) {
        if (diskAccount.token.refresh_token !== expectedRefresh) {
          throw new CodedAccountError('credentials_updated', bt('accounts.err.credentials_updated'));
        }
      }

      if (isRefreshUpdate && !diskAccount) {
        throw new CodedAccountError('deleted_stop_refresh', bt('accounts.err.deleted_stop_refresh', { id: account.id }));
      }

      let toSave: Account = account;
      let quotaPreservedFromDisk = false;
      if (isRefreshUpdate && diskAccount) {
        // H-37: Never let an older local refresh overwrite a newer already-persisted quota snapshot (e.g. from SSH).
        const diskStamp = Number(diskAccount.quota?.last_updated ?? 0);
        const incomingStamp = Number(account.quota?.last_updated ?? 0);
        const diskHasModels = Boolean(diskAccount.quota && Array.isArray(diskAccount.quota.models) && diskAccount.quota.models.length > 0);
        const incomingHasModels = Boolean(account.quota && Array.isArray(account.quota.models) && account.quota.models.length > 0);
        const preserveNewerDiskQuota = Boolean(
          diskHasModels &&
          incomingHasModels &&
          diskStamp > 0 &&
          incomingStamp > 0 &&
          incomingStamp < diskStamp
        );
        quotaPreservedFromDisk = preserveNewerDiskQuota;
        toSave = {
          ...diskAccount,
          name: diskAccount.name || account.name,
          token: {
            ...diskAccount.token,
            ...account.token,
          },
          custom_label: diskAccount.custom_label,
          disabled: diskAccount.disabled,
          disabled_reason: diskAccount.disabled_reason,
          disabled_at: diskAccount.disabled_at,
          protected_models: diskAccount.protected_models,
          created_at: diskAccount.created_at,
          quota: preserveNewerDiskQuota ? diskAccount.quota : account.quota,
          quota_refresh_error: preserveNewerDiskQuota ? diskAccount.quota_refresh_error : account.quota_refresh_error,
          quota_refresh_error_code: preserveNewerDiskQuota
            ? (diskAccount.quota_refresh_error_code ?? null)
            : (account.quota_refresh_error_code ?? null),
        };
      }

      if (diskAccount?.insiders_quota && !toSave.insiders_quota) {
        toSave = { ...toSave, insiders_quota: diskAccount.insiders_quota,
          insiders_quota_refresh_error: diskAccount.insiders_quota_refresh_error };
      }

      // H-28: Check tombstones before committing; if clearing is needed, include tombstonesPath in the same atomic commitFileSet.
      let nextTombstonesPayload: string | null = null;
      if (!isRefreshUpdate) {
        const tombList = await this.loadTombstones();
        if (tombList.length > 0) {
          const emailKey = (toSave.email || '').toLowerCase();
          const filtered = tombList.filter(item => item.id !== toSave.id && (!emailKey || item.email.toLowerCase() !== emailKey));
          if (filtered.length !== tombList.length) {
            nextTombstonesPayload = JSON.stringify(filtered, null, 2) + '\n';
          }
        }
      }

      // Update index summary
      const index = await this.loadIndex();
      const summary: AccountSummary = {
        id: toSave.id,
        email: toSave.email,
        name: toSave.name,
        disabled: toSave.disabled,
        disabled_reason: toSave.disabled_reason,
        disabled_at: toSave.disabled_at,
        protected_models: toSave.protected_models ?? [],
        created_at: toSave.created_at,
        last_used: toSave.last_used,
        custom_label: toSave.custom_label,
        quota: toSave.quota,
        quota_refresh_error: toSave.quota_refresh_error,
        quota_refresh_error_code: toSave.quota_refresh_error_code ?? null,
        revision: computeAccountRevision(toSave),
        quota_last_updated: toSave.quota?.last_updated ?? 0,
      };

      const existingIdx = index.accounts.findIndex(a => a.id === toSave.id);
      if (existingIdx >= 0) {
        index.accounts[existingIdx] = summary;
      } else {
        index.accounts.unshift(summary);
      }

      if (!index.current_account_id) {
        index.current_account_id = toSave.id;
      }
      const serializedAccount = JSON.stringify(toSave, null, 2) + '\n';
      if (nextTombstonesPayload !== null) {
        await commitFileSet(
          join(this.stateDir, 'account-import-commit.json'),
          [
            { path: accountPath, after: serializedAccount },
            { path: this.tombstonesPath, after: nextTombstonesPayload },
            { path: this.indexPath, after: JSON.stringify(index, null, 2) + '\n' },
          ],
          { rollbackOnFailure: true },
        );
      } else {
        // 成对原子写入账号文件与索引文件，杜绝两次独立落盘中间崩溃引起的索引不一致
        await commitAccountAndIndex(accountPath, toSave, this.indexPath, index);
      }
      this.indexCache = null;
      this.accountCache.delete(toSave.id);
      // H-40: Compute digest directly from the committed payload instead of re-reading from disk.
      const nextDigest = createHash('sha256').update(serializedAccount, 'utf8').digest('hex');
      this.accountFileDigests.set(account, nextDigest);
      this.accountFileDigests.set(toSave, nextDigest);
      if (options?.outResult) {
        options.outResult.savedAccount = structuredClone(toSave);
        options.outResult.quotaPreservedFromDisk = quotaPreservedFromDisk;
      }
    });
  }

  /**
   * 从在线 SSH 会话只读探测结果安全回写本机已保存账号的配额展示快照与订阅等级：
   * 绝不触碰 token、备注、排序等字段；仅当远端配额模型非空且时间更新鲜（或存在陈旧报错需清除）时落盘。
   */
  async syncRemoteObservedQuota(
    accountId: string,
    remoteQuota: QuotaData | null | undefined,
    tier?: string | null,
    options?: { environmentId?: string | null },
  ): Promise<Account | null> {
    const id = String(accountId || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !remoteQuota || !Array.isArray(remoteQuota.models) || remoteQuota.models.length === 0) {
      return null;
    }
    await this.init();
    return this.withWriteLock(async () => {
      const diskAccount = await this.getAccount(id);
      if (!diskAccount) return null;
      const diskStamp = Number(diskAccount.quota?.last_updated ?? 0);
      const remoteStamp = Number(remoteQuota.last_updated ?? 0);
      const remoteProjectId = typeof remoteQuota.refresh_state?.projectId === 'string' ? remoteQuota.refresh_state.projectId.trim() : '';
      const diskProjectId = typeof diskAccount.token?.project_id === 'string' ? diskAccount.token.project_id.trim() : '';
      if (remoteProjectId && diskProjectId && remoteProjectId !== diskProjectId) {
        return diskAccount;
      }
      const hasDiskQuota = Boolean(
        diskAccount.quota && Array.isArray(diskAccount.quota.models) && diskAccount.quota.models.length > 0
      );
      if (hasDiskQuota && diskStamp > 0 && (!Number.isFinite(remoteStamp) || remoteStamp <= 0 || remoteStamp < diskStamp)) {
        return diskAccount;
      }
      const hasErrorToClear = Boolean(diskAccount.quota_refresh_error || diskAccount.quota_refresh_error_code);
      if (hasDiskQuota && remoteStamp > 0 && remoteStamp === diskStamp && !hasErrorToClear) {
        return diskAccount;
      }

      const oldQuota = diskAccount.quota;
      const remoteSummaryFailed = remoteQuota.refresh_state?.complete === false || (remoteQuota.quota_groups?.length ?? 0) === 0;
      const nextTier = mergeSubscriptionTier(
        typeof tier === 'string' && tier.trim() ? tier.trim() : remoteQuota.subscription_tier,
        oldQuota?.subscription_tier,
        { allowFreeDowngrade: !remoteSummaryFailed }
      );
      const nowMs = Date.now();
      const staleSeconds = this.getConfiguredQuotaStaleSeconds();
      const freshGroups = normalizeStoredGroups(remoteQuota.quota_groups, remoteQuota.last_updated, 'live');
      const prevGroups = normalizeStoredGroups(oldQuota?.quota_groups, oldQuota?.last_updated ?? remoteQuota.last_updated);
      const { groups, staleGroups } = mergeGroupsWithPrevious(freshGroups, prevGroups, nowMs);
      const { models, carriedCount } = mergeModelsWithPrevious(
        remoteQuota.models.map(model => normalizedModelFromStored(model, 'live')),
        (oldQuota?.models ?? []).map(model => normalizedModelFromStored(model))
      );
      const missingWindows = groups.flatMap(group =>
        group.buckets.filter(bucket => bucket.stale).map(bucket => ({ family: group.family, window: bucket.window }))
      );
      const baseRefreshState = remoteQuota.refresh_state ?? this.getAccountQuotaOverview({ quota: remoteQuota }).refreshState;
      const completeNow = Boolean(
        baseRefreshState.complete !== false &&
        staleGroups.length === 0 &&
        groups.length > 0 &&
        missingWindows.length === 0
      );
      const obsValues = [
        ...groups.map(g => g.observed_at),
        ...staleGroups.map(sg => sg.observed_at),
      ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      const effectiveLastUpdated =
        staleGroups.length > 0 && obsValues.length > 0
          ? Math.floor(Math.min(...obsValues))
          : freshGroups.length === 0 && typeof oldQuota?.last_updated === 'number' && oldQuota.last_updated > 0
            ? oldQuota.last_updated
            : remoteQuota.last_updated;
      const mergedQuota: QuotaData = {
        ...remoteQuota,
        last_updated: effectiveLastUpdated,
        ...(nextTier ? { subscription_tier: nextTier } : {}),
        models: applyFamilyWindows(models, familyWindowsFromGroups(groups, nowMs, staleSeconds)).map(modelQuotaFromNormalized),
        quota_groups: groups.map(groupToQuotaGroup),
        ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
        refresh_state: {
          ...baseRefreshState,
          complete: completeNow,
          missingWindows,
          carriedGroups: staleGroups.length,
          carriedModels: carriedCount,
        },
      };
      const toSave: Account = {
        ...diskAccount,
        quota: mergedQuota,
        quota_refresh_error: completeNow ? null : (diskAccount.quota_refresh_error ?? null),
        quota_refresh_error_code: completeNow ? null : (diskAccount.quota_refresh_error_code ?? null),
      };
      const accountPath = join(this.accountsDir, `${id}.json`);
      const index = await this.loadIndex();
      const summary: AccountSummary = {
        id: toSave.id,
        email: toSave.email,
        name: toSave.name,
        disabled: toSave.disabled,
        disabled_reason: toSave.disabled_reason,
        disabled_at: toSave.disabled_at,
        protected_models: toSave.protected_models ?? [],
        created_at: toSave.created_at,
        last_used: toSave.last_used,
        custom_label: toSave.custom_label,
        quota: toSave.quota,
        quota_refresh_error: toSave.quota_refresh_error,
        quota_refresh_error_code: toSave.quota_refresh_error_code,
        revision: computeAccountRevision(toSave),
        quota_last_updated: toSave.quota?.last_updated ?? 0,
      };
      const existingIdx = index.accounts.findIndex(a => a.id === id);
      if (existingIdx >= 0) {
        index.accounts[existingIdx] = summary;
      } else {
        index.accounts.unshift(summary);
      }
      await commitAccountAndIndex(accountPath, toSave, this.indexPath, index);
      this.indexCache = null;
      this.accountCache.delete(id);
      const nextDigest = createHash('sha256').update(JSON.stringify(toSave, null, 2) + '\n', 'utf8').digest('hex');
      this.accountFileDigests.set(toSave, nextDigest);
      this.emitLiveQuotaObserved({
        accountId: toSave.id,
        accountEmail: toSave.email,
        subscriptionTier: toSave.quota?.subscription_tier ?? nextTier ?? null,
        environmentKind: 'ssh',
        environmentId: options?.environmentId ?? 'ssh',
        quota: mergedQuota,
        nowMs,
      });
      return toSave;
    });
  }

  /**
   * 原子读-改-写：在锁内读取最新账号数据，执行 mutator，然后落盘更新，
   * 彻底杜绝先读出旧快照、再覆盖期间并发更新（如配额刷新）的 Lost Update 问题。
   */
  async updateAccount<T>(id: string, mutate: (current: Account) => T | Promise<T>): Promise<{ account: Account; result: T }> {
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAccount(id);
      if (!current) throw new Error(bt('accounts.err.not_found_by_id', { id }));
      const result = await mutate(current);
      await this.saveAccount(current);
      return { account: current, result };
    });
  }

  async renameAccount(id: string, name: string): Promise<Account> {
    if (typeof name !== "string" || name.trim().length > 80) throw new Error(bt('accounts.err.name_too_long'));
    return (await this.updateAccount(id, current => { current.name = name.trim() || current.email.split('@')[0] || current.email; })).account;
  }

  private static parseExplicitExpiryTimestamp(rawExpiryTs: unknown, rawExpiryIso: unknown): number | undefined {
    return parseExplicitExpiryTimestamp(rawExpiryTs, rawExpiryIso);
  }

  async upsertAccount(data: any): Promise<Account> {
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const assertSafeString = (val: unknown, maxLen: number): string | null | undefined => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        if (typeof val !== 'string') throw new Error(bt('accounts.err.invalid_id'));
        if (val.length > maxLen || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) {
          throw new Error(bt('accounts.err.invalid_id'));
        }
        return val;
      };
      const email = String(data.email ?? data.token?.email ?? data.id_token_email ?? '').trim();
      if (email.length > 320 || /[\r\n\x00-\x1f\x7f]/.test(email)) {
        throw new Error(bt('accounts.err.invalid_id'));
      }
      const emailLower = email.toLowerCase();
      const byEmail = emailLower ? index.accounts.find(a => a.email.toLowerCase() === emailLower) : undefined;
      const byId = data.id ? index.accounts.find(a => a.id === data.id) : undefined;
      const existingSummary = byEmail ?? (!emailLower ? byId : undefined);

      let account: Account;
      if (data.id !== undefined && data.id !== null) {
        if (typeof data.id !== 'string' || data.id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(data.id)) {
          throw new Error(bt('accounts.err.invalid_id'));
        }
      }
      const now = Math.floor(Date.now() / 1000);
      const refreshToken = assertSafeString(data.refreshToken ?? data.refresh_token ?? data.token?.refresh_token ?? data.token?.refreshToken, 16384) ?? undefined;
      const accessToken = assertSafeString(data.accessToken ?? data.access_token ?? data.token?.access_token ?? data.token?.accessToken, 16384) ?? undefined;
      const rawExpiresIn = data.expiresIn ?? data.expires_in ?? data.token?.expires_in ?? data.token?.expiresIn;
      const expiresIn = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) ? Math.floor(rawExpiresIn) : undefined;
      const explicitExpiryTs = AccountsManager.parseExplicitExpiryTimestamp(
        data.expiryTimestamp ?? data.expiry_timestamp ?? data.token?.expiry_timestamp ?? data.token?.expiryTimestamp,
        data.expiry ?? data.token?.expiry
      );
      const customLabel = assertSafeString(data.custom_label !== undefined ? data.custom_label : data.customLabel, 160);
      const name = assertSafeString(data.name, 160);
      const projectId = assertSafeString(data.projectId !== undefined ? data.projectId : (data.project_id !== undefined ? data.project_id : (data.token?.project_id !== undefined ? data.token.project_id : data.token?.projectId)), 256);
      const oauthClientKey = assertSafeString(data.oauthClientKey !== undefined ? data.oauthClientKey : (data.oauth_client_key !== undefined ? data.oauth_client_key : (data.token?.oauth_client_key !== undefined ? data.token.oauth_client_key : data.token?.oauthClientKey)), 256);
      const isGcpTos = data.isGcpTos !== undefined ? data.isGcpTos : (data.is_gcp_tos !== undefined ? data.is_gcp_tos : (data.token?.is_gcp_tos !== undefined ? data.token.is_gcp_tos : data.token?.isGcpTos));
      const idToken = assertSafeString(data.idToken !== undefined ? data.idToken : (data.id_token !== undefined ? data.id_token : (data.token?.id_token !== undefined ? data.token.id_token : data.token?.idToken)), 32768);
      const tokenType = assertSafeString(data.token_type ?? data.tokenType ?? data.token?.token_type ?? data.token?.tokenType, 64) ?? undefined;

      if (existingSummary) {
        const existing = await this.getAccount(existingSummary.id, { bypassCache: true });
        if (!existing) {
          throw new Error(bt('accounts.err.not_found_by_id', { id: existingSummary.id }));
        }
        const hasNewCreds = Boolean(refreshToken || (accessToken && accessToken !== 'pending_refresh'));
        const resolvedExpiryTs = explicitExpiryTs !== undefined
          ? explicitExpiryTs
          : (expiresIn !== undefined ? now + expiresIn : existing.token.expiry_timestamp);
        const resolvedExpiresIn = explicitExpiryTs !== undefined
          ? (expiresIn ?? Math.max(0, explicitExpiryTs - now))
          : (expiresIn ?? existing.token.expires_in);
        const refreshTokenChanged = Boolean(refreshToken && refreshToken !== existing.token.refresh_token);
        const existingAccessValid = Boolean(
          existing.token.access_token && existing.token.access_token !== 'pending_refresh'
        );
        const incomingAccessValid = Boolean(accessToken && accessToken !== 'pending_refresh');
        // Never regress a fresher valid access_token on the same refresh_token with an older/expired disk snapshot.
        const preserveExistingAccess =
          !refreshTokenChanged &&
          existingAccessValid &&
          Number.isFinite(existing.token.expiry_timestamp) &&
          (!incomingAccessValid || existing.token.expiry_timestamp > resolvedExpiryTs);
        const finalAccessToken = preserveExistingAccess
          ? existing.token.access_token
          : (accessToken ?? existing.token.access_token);
        const finalExpiryTs = preserveExistingAccess ? existing.token.expiry_timestamp : resolvedExpiryTs;
        const finalExpiresIn = preserveExistingAccess ? existing.token.expires_in : resolvedExpiresIn;
        const hadMissingOAuthClientError =
          existing.quota_refresh_error_code === 'missing_oauth_client' ||
          (typeof existing.quota_refresh_error === 'string' && MISSING_OAUTH_CLIENT_PATTERN.test(existing.quota_refresh_error.trim()));
        const hasUsableAccessToken = Boolean(
          finalAccessToken &&
          finalAccessToken !== 'pending_refresh' &&
          Number.isFinite(finalExpiryTs) &&
          finalExpiryTs > now + 300
        );
        const oauthConfigured = Boolean(getGoogleClientId() && getGoogleClientSecret());
        const shouldClearQuotaRefreshError =
          hasNewCreds && (!hadMissingOAuthClientError || refreshTokenChanged || hasUsableAccessToken || oauthConfigured);
        account = {
          ...existing,
          name: name !== undefined ? name : existing.name,
          custom_label: customLabel !== undefined ? customLabel : existing.custom_label,
          disabled: false,
          disabled_reason: null,
          disabled_at: null,
          ...(shouldClearQuotaRefreshError ? {
            quota_refresh_error: null,
            quota_refresh_error_code: null,
          } : {}),
          ...(hasNewCreds ? {
            validation_blocked: false,
            validation_blocked_until: null,
            validation_blocked_reason: null,
            validation_url: null,
          } : {}),
          token: {
            ...existing.token,
            refresh_token: refreshToken || existing.token.refresh_token,
            access_token: finalAccessToken,
            expires_in: finalExpiresIn,
            expiry_timestamp: finalExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : (existing.token.token_type || 'Bearer'),
            email: email || existing.token.email || existing.email,
            project_id: projectId !== undefined ? projectId : existing.token.project_id,
            oauth_client_key: oauthClientKey !== undefined ? oauthClientKey : existing.token.oauth_client_key,
            is_gcp_tos: isGcpTos !== undefined ? Boolean(isGcpTos) : existing.token.is_gcp_tos,
            id_token: idToken !== undefined ? idToken : existing.token.id_token,
          },
        };
      } else {
        if (!refreshToken) throw new CodedAccountError('missing_refresh_token', bt('accounts.err.missing_refresh_token'));
        if (!email) throw new CodedAccountError('missing_email', bt('accounts.err.missing_email'));
        const id = (data.id && !byId) ? String(data.id) : randomUUID();
        const resolvedExpiryTs = explicitExpiryTs !== undefined
          ? explicitExpiryTs
          : now + (expiresIn ?? 3600);
        const exp = explicitExpiryTs !== undefined
          ? (expiresIn ?? Math.max(0, explicitExpiryTs - now))
          : (expiresIn ?? 3600);
        account = {
          id,
          email,
          name: name ?? null,
          token: {
            access_token: accessToken ?? 'pending_refresh',
            refresh_token: refreshToken,
            expires_in: exp,
            expiry_timestamp: resolvedExpiryTs,
            token_type: typeof tokenType === 'string' && tokenType ? tokenType : 'Bearer',
            email,
            project_id: projectId ?? null,
            oauth_client_key: oauthClientKey ?? null,
            is_gcp_tos: Boolean(isGcpTos ?? false),
            id_token: idToken ?? null,
          },
          device_profile: generateDeviceProfile(),
          quota: null,
          disabled: false,
          protected_models: Array.isArray(data.protected_models) ? data.protected_models.filter((m: unknown): m is string => typeof m === 'string') : [],
          validation_blocked: false,
          created_at: typeof data.created_at === 'number' && Number.isFinite(data.created_at) ? Math.floor(data.created_at) : now,
          last_used: typeof data.last_used === 'number' && Number.isFinite(data.last_used) ? Math.floor(data.last_used) : now,
          custom_label: customLabel ?? null,
        };
      }

      await this.saveAccount(account);
      return account;
    });
  }

  private createBackupHost(): AccountBackupHost {
    return {
      stateDir: this.stateDir,
      accountsDir: this.accountsDir,
      indexPath: this.indexPath,
      tombstonesPath: this.tombstonesPath,
      init: () => this.init(),
      withWriteLock: <T>(fn: () => Promise<T>) => this.withWriteLock(fn),
      loadIndex: () => this.loadIndex(),
      getAccount: (id: string) => this.getAccount(id),
      loadTombstones: () => this.loadTombstones(),
      deleteAccountCacheEntry: (id: string) => { this.accountCache.delete(id); },
      clearIndexCache: () => { this.indexCache = null; },
    };
  }

  /**
   * 批量从 JSON 文件或目录导入账号（单锁批量事务，仅按标准化 email 去重，隔离外部 id 碰撞）
   */
  async importAccountsFromJson(rawPaths: unknown): Promise<{
    imported: number;
    updated: number;
    skipped: Array<{ source: string; reason: string }>;
    expiredWithoutRefreshConfig: number;
  }> {
    return importAccountsFromJsonWithHost(this.createBackupHost(), rawPaths);
  }

  /**
   * 自动探测或从指定路径批量导入本机常见兼容工具的账号 JSON 凭据（支持 dryRun 仅探测不写入）
   */
  async importAccountsFromLocalScan(
    homeDir: string,
    options: { customPaths?: unknown; env?: NodeJS.ProcessEnv; dryRun?: boolean; scanToken?: string } = {}
  ): Promise<LocalAccountScanImportResult> {
    return importAccountsFromLocalScanWithHost(this.createBackupHost(), homeDir, options);
  }

  /**
   * 导出账号备份 JSON（支持全量或按 accountIds 选择导出；强制 confirmed === true，由后端直接以 0600 权限原子落盘，IPC 零凭据返回）
   */
  async exportAccountsBackup(
    targetPath: string,
    confirmed: boolean,
    accountIds?: string[]
  ): Promise<{ path: string; count: number }> {
    return exportAccountsBackupWithHost(this.createBackupHost(), targetPath, confirmed, accountIds);
  }

  async addAccountWithRefreshToken(
    raw: string,
    fetchImpl: typeof fetch = globalThis.fetch,
    options?: { signal?: AbortSignal; beforeCommit?: () => void }
  ): Promise<Account> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const refreshToken = String(raw).trim();
    if (!refreshToken || refreshToken.length > 8192 || /[\r\n\x00]/.test(refreshToken)) throw new CodedAccountError('invalid_refresh_token', bt('accounts.err.invalid_refresh_token'));
    const clientId = getGoogleClientId(), clientSecret = getGoogleClientSecret();
    if (fetchImpl === globalThis.fetch && (!clientId || !clientSecret)) {
      throw new CodedAccountError('missing_oauth_client', bt('oauth.err.missing_client'));
    }
    const outboundFetch = resolveOutboundFetch(fetchImpl);
    const makeTimeoutSignal = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000));
    const tokenReply = await outboundFetch('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: makeTimeoutSignal(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
    }).catch((err) => {
      if (signal?.aborted) throw err;
      throw new CodedAccountError('token_network', bt('accounts.err.token_network'));
    });
    signal?.throwIfAborted();
    if (!tokenReply.ok) throw new CodedAccountError('token_invalid', bt('accounts.err.token_invalid'));
    const token: any = await tokenReply.json();
    signal?.throwIfAborted();
    if (typeof token.access_token !== 'string' || !token.access_token) throw new CodedAccountError('token_no_access', bt('accounts.err.token_no_access'));
    const identityReply = await outboundFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` }, signal: makeTimeoutSignal(),
    }).catch((err) => {
      if (signal?.aborted) throw err;
      throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
    });
    signal?.throwIfAborted();
    if (!identityReply.ok) throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
    const identity: any = await identityReply.json();
    signal?.throwIfAborted();
    if (typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email === false) throw new CodedAccountError('email_unverified', bt('accounts.err.email_unverified'));
    // P1-07: 在账号写锁内先校验取消并进入不可取消 commit 阶段，防止取消后仍落盘账号。
    return this.withWriteLock(async () => {
      signal?.throwIfAborted();
      options?.beforeCommit?.();
      return this.upsertAccount({
        email: identity.email,
        name: identity.name,
        accessToken: token.access_token,
        refreshToken: token.refresh_token || refreshToken,
        expiresIn: Number(token.expires_in) || 3600,
        idToken: token.id_token,
      });
    });
  }

  async addAccountFromOAuth(
    token: { access_token: string; refresh_token: string; expires_in?: number; id_token?: string },
    signal: AbortSignal,
    fetchImpl: typeof fetch = globalThis.fetch,
    options?: { beforeCommit?: () => void },
  ): Promise<void> {
    const outboundFetch = resolveOutboundFetch(fetchImpl);
    const reply = await outboundFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!reply.ok) throw new CodedAccountError('oauth_verify_failed', bt('accounts.err.oauth_verify_failed'));
    const identity: any = await reply.json();
    if (typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email !== true) throw new CodedAccountError('oauth_unverified_email', bt('accounts.err.oauth_unverified_email'));
    await this.init();
    await this.withWriteLock(async () => {
      signal.throwIfAborted();
      options?.beforeCommit?.();
      await this.upsertAccount({ email: identity.email, name: identity.name, accessToken: token.access_token,
        refreshToken: token.refresh_token, expiresIn: Number(token.expires_in) || 3600, idToken: token.id_token });
    });
  }

  async deleteAccount(id: string): Promise<boolean> {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const summary = index.accounts.find(item => item.id === id);
      const existing = await this.getAccount(id).catch(() => null);
      const email = existing?.email ?? summary?.email ?? '';
      const accountPath = join(this.accountsDir, `${id}.json`);
      const tombstones = (await this.loadTombstones()).filter(item => item.id !== id && (!email || item.email.toLowerCase() !== email.toLowerCase()));
      if (summary || existing) tombstones.push({ id, email, at: Math.floor(Date.now()/1000) });
      index.accounts = index.accounts.filter(a => a.id !== id);
      if (index.current_account_id === id) index.current_account_id = null;
      await commitFileSet(join(this.stateDir, 'account-delete-commit.json'), [
        { path: this.tombstonesPath, after: JSON.stringify(tombstones.slice(-500), null, 2)+'\n' },
        { path: accountPath, after: null },
        { path: this.indexPath, after: JSON.stringify(index, null, 2)+'\n' },
      ]);
      this.indexCache = null;
      this.accountCache.delete(id);
      await this.purgeLegacyRemovedSnapshots(id, email).catch(() => {});
      return true;
    });
  }

  private async purgeLegacyRemovedSnapshots(id: string, email: string): Promise<void> {
    const removedDir = join(this.stateDir, 'accounts-removed');
    const entries = await readdir(removedDir).catch(() => null);
    if (!entries) return;
    const emailLower = email.trim().toLowerCase();
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactLegacyFilenameRe = new RegExp(`^${escapedId}-\\d+(?:-[a-z0-9]+)?\\.json$`, 'i');
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const entryPath = join(removedDir, entry);
      let matched = false;
      let parsedRecord: Record<string, any> | null = null;
      try {
        const parsed = JSON.parse(sanitizeJsonString(await readFile(entryPath)));
        if (parsed && typeof parsed === 'object' && parsed.account && typeof parsed.account === 'object') {
          parsedRecord = parsed;
        }
      } catch {
        parsedRecord = null;
      }
      if (parsedRecord) {
        // H-30: When snapshot JSON is readable, determine ownership strictly by exact account.id or email.
        const archivedId = typeof parsedRecord.account.id === 'string' ? parsedRecord.account.id : '';
        const archivedEmail = typeof parsedRecord.account.email === 'string'
          ? parsedRecord.account.email.trim().toLowerCase()
          : '';
        matched = archivedId === id || (emailLower !== '' && archivedEmail !== '' && archivedEmail === emailLower);
      } else {
        // Unparseable legacy file: only match strict `${id}-${timestamp}.json`, never broad `${id}-` prefix.
        matched = exactLegacyFilenameRe.test(entry);
      }
      if (matched) {
        await unlinkWithRetry(entryPath).catch(() => unlink(entryPath).catch(() => {}));
      }
    }
    const remaining = await readdir(removedDir).catch(() => []);
    if (remaining.length === 0) {
      await rmdir(removedDir).catch(() => {});
    }
  }

  async reorderAccounts(ids: string[]): Promise<AccountIndex> {
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      const idMap = new Map(index.accounts.map(a => [a.id, a]));
      const reordered: AccountSummary[] = [];

      for (const id of ids) {
        const item = idMap.get(id);
        if (item) {
          reordered.push(item);
          idMap.delete(id);
        }
      }
      // Append remaining
      for (const remaining of idMap.values()) {
        reordered.push(remaining);
      }

      index.accounts = reordered;
      await this.saveIndex(index);
      return index;
    });
  }

  async setCurrentAccount(id: string, target?: 'app' | 'ide' | 'vscode' | 'all'): Promise<void> {
    await this.init();
    return this.withWriteLock(async () => {
      const index = await this.loadIndex();
      if (!index.accounts.some(a => a.id === id)) {
        throw new Error(bt('accounts.err.not_found_simple', { id }));
      }

      const now = Math.floor(Date.now() / 1000);
      const acc = await this.getAccount(id);
      if (acc) {
        acc.last_used = now;
        await this.saveAccount(acc);
      }

      const latest = await this.loadIndex();
      switch (target) {
        case 'ide':
          latest.current_ide_account_id = id;
          break;
        case 'vscode':
          latest.current_vscode_account_id = id;
          break;
        case 'all':
          latest.current_account_id = id;
          latest.current_ide_account_id = id;
          latest.current_vscode_account_id = id;
          break;
        default:
          latest.current_account_id = id;
          break;
      }

      latest.current_target_ide = target ?? 'app';
      await this.saveIndex(latest);
      this.desktopEmailCache = null;
      this.liveProbeCache = null;
    });
  }

  // ---- 额度与监控双窗口熔合体系 ----

  fuseQuota(fetchAvailableModelsData: any, quotaSummaryData?: any): QuotaData {
    return fuseQuotaData(fetchAvailableModelsData, quotaSummaryData);
  }

  // ---- 智能轮换调度策略配置与推荐算法 ----

  async getAutoSwitchConfig(): Promise<AutoSwitchConfig> {
    try {
      const raw = await readFile(this.autoSwitchPath, 'utf8');
      const parsed = JSON.parse(raw);
      validateAccountPolicy(parsed);
      const reserve = Math.min(98, Math.max(1, Number(parsed.reserve_percentage ?? parsed.reservePercentage) || 10));
      const candidateMin = Math.min(100, Math.max(2, Number(parsed.candidate_min_percentage ?? parsed.candidateMinPercentage) || 30));
      if (reserve >= candidateMin) throw Error(bt('accounts.err.threshold_relation'));
      return {
        enabled: parsed.enabled ?? false,
        strategy: parsed.strategy === 'round_robin' ? 'round_robin' : 'priority',
        reserve_percentage: reserve,
        reservePercentage: reserve,
        candidate_min_percentage: candidateMin,
        candidateMinPercentage: candidateMin,
        monitored_model: parsed.monitored_model ?? 'all',
        candidate_account_ids: Array.isArray(parsed.candidate_account_ids) ? parsed.candidate_account_ids : [],
        last_switched_id: parsed.last_switched_id ?? undefined,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error(bt('accounts.err.policy_corrupted'));
      return {
        enabled: false,
        strategy: 'priority',
        reserve_percentage: 10,
        reservePercentage: 10,
        candidate_min_percentage: 30,
        candidateMinPercentage: 30,
        monitored_model: 'all',
        candidate_account_ids: [],
      };
    }
  }

  private resolveValidatedPolicyConfig(
    config: Partial<AutoSwitchConfig> & Record<string, any>,
    current: AutoSwitchConfig
  ): AutoSwitchConfig {
    validateAccountPolicy(config);
    const reserveRaw = config.reserve_percentage ?? config.reservePercentage;
    if (reserveRaw !== undefined) {
      const num = Number(reserveRaw);
      if (isNaN(num) || num < 1 || num > 98) {
        throw new Error(bt('accounts.err.reserve_range'));
      }
    }
    const candidateMinRaw = config.candidate_min_percentage ?? config.candidateMinPercentage;
    if (candidateMinRaw !== undefined) {
      const num = Number(candidateMinRaw);
      if (isNaN(num) || num < 2 || num > 100) {
        throw new Error(bt('accounts.err.candidate_range'));
      }
    }
    const reserve = reserveRaw !== undefined ? Number(reserveRaw) : current.reserve_percentage;
    const candidateMin = candidateMinRaw !== undefined ? Number(candidateMinRaw) : current.candidate_min_percentage;
    if (reserve >= candidateMin) {
      throw new Error(bt('accounts.err.threshold_gt'));
    }
    return {
      enabled: config.enabled !== undefined ? Boolean(config.enabled) : current.enabled,
      strategy: config.strategy !== undefined ? (config.strategy === 'round_robin' ? 'round_robin' : 'priority') : current.strategy,
      reserve_percentage: reserve,
      reservePercentage: reserve,
      candidate_min_percentage: candidateMin,
      candidateMinPercentage: candidateMin,
      monitored_model: config.monitored_model !== undefined ? config.monitored_model : current.monitored_model,
      candidate_account_ids: Array.isArray(config.candidate_account_ids) ? config.candidate_account_ids : current.candidate_account_ids,
      last_switched_id: config.last_switched_id !== undefined ? (config.last_switched_id ?? undefined) : current.last_switched_id,
    };
  }

  async setAutoSwitchConfig(config: Partial<AutoSwitchConfig> & Record<string, any>): Promise<AutoSwitchConfig> {
    validateAccountPolicy(config);
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAutoSwitchConfig();
      const updated = this.resolveValidatedPolicyConfig(config, current);
      await atomicJson(this.autoSwitchPath, updated);
      return updated;
    });
  }

  async recordAutoSwitchChoice(accountId: string): Promise<void> {
    await this.setAutoSwitchConfig({ last_switched_id: accountId });
  }

  /**
   * 提取账号指定模型的可用额度百分比（结合 5 小时与周额度进行双窗口熔合与硬拦截）
   */
  getAccountRemaining(account: Account, monitoredModel = 'all'): number | null {
    return computeAccountRemaining(account, monitoredModel, {
      staleAfterSeconds: this.getConfiguredQuotaStaleSeconds(),
    });
  }

  private subscriptionTierRank(account: Account | AccountSummary | null | undefined): number {
    return subscriptionTierRank(account);
  }

  /**
   * 智能挑选最佳切号候选账号（高阶订阅 ULTRA > PRO > FREE 优先，杜绝把免费账号优先推荐于 PRO 账号之上）
   */
  async selectBestAccount(config?: Partial<AutoSwitchConfig> & Record<string, any>, options?: { currentId?:string; currentEmail?:string; currentQuota?:QuotaData }): Promise<{
    currentAccount: Account | null;
    bestCandidate: Account | null;
    shouldSwitch: boolean;
    reason: string;
  }> {
    if (config !== undefined) validateAccountPolicy(config);
    const savedCfg = await this.getAutoSwitchConfig();
    const cfg = config !== undefined ? this.resolveValidatedPolicyConfig(config, savedCfg) : savedCfg;
    const index = await this.loadIndex();
    const currentId = options?.currentId ?? index.current_account_id;
    const storedCurrent = currentId ? await this.getAccount(currentId) : null;
    const currentAccount = storedCurrent && options?.currentQuota && options.currentEmail?.toLowerCase()===storedCurrent.email.toLowerCase()
      ? {...storedCurrent,quota:options.currentQuota} : storedCurrent;

    if (!cfg.enabled) {
      return {
        currentAccount,
        bestCandidate: null,
        shouldSwitch: false,
        reason: bt('accounts.recommend.disabled'),
      };
    }

    if (!currentAccount) {
      return { currentAccount: null, bestCandidate: null, shouldSwitch: false, reason: bt('accounts.recommend.no_current') };
    }

    const effectiveModel = resolveEffectiveMonitoredModel(currentAccount, cfg.monitored_model);
    const currentRem = this.getAccountRemaining(currentAccount, effectiveModel);
    const isLow = currentRem !== null && currentRem <= cfg.reserve_percentage;

    const candidateIds = cfg.candidate_account_ids.length > 0
      ? cfg.candidate_account_ids.filter(id => id !== currentId)
      : index.accounts.map(a => a.id).filter(id => id !== currentId);

    const candidates: Account[] = [];
    for (const cid of candidateIds) {
      const acc = await this.getAccount(cid);
      if (acc) candidates.push(acc);
    }

    // Filter valid & evaluate each candidate across fresh / snapshot / cooldown_elapsed tiers
    const nowMs = Date.now();
    const staleAfterSeconds = this.getConfiguredQuotaStaleSeconds();
    type ScoredCandidate = { acc: Account; evalResult: StandbyCandidateEvaluation; tierRank: number };
    const allValidScored: ScoredCandidate[] = [];
    for (const acc of candidates) {
      const evalResult = evaluateStandbyCandidate(acc, cfg.monitored_model, {
        staleAfterSeconds,
        nowMs,
        minPercentage: cfg.candidate_min_percentage,
      });
      if (!evalResult) continue;
      allValidScored.push({ acc, evalResult, tierRank: this.subscriptionTierRank(acc) });
    }

    if (allValidScored.length === 0) {
      return {
        currentAccount,
        bestCandidate: null,
        shouldSwitch: false,
        reason: bt('accounts.recommend.no_candidates'),
      };
    }

    // 优先在付费高阶账号（ULTRA / PRO / 企业待确认）中挑选；仅当没有任何达标高阶账号时才回退考虑 FREE 账号
    const paidScored = allValidScored.filter(item => item.tierRank >= 2);
    const validScored = paidScored.length > 0 ? paidScored : allValidScored;

    let bestItem: ScoredCandidate;
    if (cfg.strategy === 'round_robin') {
      // 环形轮询：基于全局候选全集池 poolOrder 与游标选择下一个可用账号（包含 fresh/snapshot/cooldown_elapsed）
      const poolOrder = cfg.candidate_account_ids.length > 0
        ? cfg.candidate_account_ids
        : index.accounts.map(a => a.id);
      const cursorId = (cfg.last_switched_id && poolOrder.includes(cfg.last_switched_id))
        ? cfg.last_switched_id
        : currentId;
      const cursorIndex = cursorId ? poolOrder.indexOf(cursorId) : -1;
      if (cursorIndex !== -1) {
        let chosen: ScoredCandidate | undefined;
        for (let i = 1; i < poolOrder.length; i++) {
          const nextId = poolOrder[(cursorIndex + i) % poolOrder.length]!;
          if (nextId === currentId) continue;
          const candidate = validScored.find(item => item.acc.id === nextId);
          if (candidate) {
            chosen = candidate;
            break;
          }
        }
        bestItem = chosen ?? validScored[0]!;
      } else {
        bestItem = validScored[0]!;
      }
    } else {
      // Priority: 先按套餐等级（ULTRA > PRO > 待确认 > FREE）降序，同等级按 fresh(rem desc) > snapshot(rem desc) > cooldown_elapsed(earliestResetMs asc)
      const tierPriority = (tier: StandbyCandidateEvaluation['tier']): number =>
        tier === 'fresh' ? 0 : tier === 'snapshot' ? 1 : 2;
      validScored.sort((a, b) => {
        const tierDiff = b.tierRank - a.tierRank;
        if (tierDiff !== 0) return tierDiff;
        const kindDiff = tierPriority(a.evalResult.tier) - tierPriority(b.evalResult.tier);
        if (kindDiff !== 0) return kindDiff;
        if (a.evalResult.tier === 'cooldown_elapsed') {
          return (a.evalResult.earliestResetMs ?? Number.MAX_SAFE_INTEGER)
            - (b.evalResult.earliestResetMs ?? Number.MAX_SAFE_INTEGER);
        }
        return (b.evalResult.remaining ?? 0) - (a.evalResult.remaining ?? 0);
      });
      bestItem = validScored[0]!;
    }

    const best = bestItem.acc;
    const bestRem = bestItem.evalResult.remaining ?? 0;
    const bestDisplay = best.name ? `${best.name} (${best.email})` : best.email;
    // 当前为 PRO/ULTRA 而唯一候选为 FREE 时，除非当前账号已彻底耗尽（0%），否则不主动触发向免费账号的降级推荐
    const isDowngradeToFree = this.subscriptionTierRank(currentAccount) >= 2 && this.subscriptionTierRank(best) < 2;
    const effectiveShouldSwitch = isLow && (!isDowngradeToFree || (currentRem !== null && currentRem <= 0));

    const switchReason = !effectiveShouldSwitch
      ? isLow && isDowngradeToFree
        ? bt('accounts.recommend.only_free')
        : currentRem === null
        ? bt('accounts.recommend.unknown')
        : bt('accounts.recommend.sufficient', { currentRem })
      : bestItem.evalResult.tier === 'cooldown_elapsed'
      ? bt('accounts.recommend.should_switch_reset', { currentRem, bestDisplay })
      : bestItem.evalResult.tier === 'snapshot'
      ? bt('accounts.recommend.should_switch_snapshot', { currentRem, bestDisplay, bestRem })
      : bt('accounts.recommend.should_switch', { currentRem, bestDisplay, bestRem });

    return {
      currentAccount,
      bestCandidate: best,
      shouldSwitch: effectiveShouldSwitch,
      reason: switchReason,
    };
  }

  /**
   * 探测运行中的 Antigravity language_server 本地 RPC 端口与 CSRF Token (双接口免密联动)
   */
  async probeLiveLanguageServer(
    fetchImpl: typeof fetch = globalThis.fetch,
    options: { forceRefresh?: boolean; identityOnly?: boolean; skipObserveEmit?: boolean } = {},
  ): Promise<LiveLanguageServerStatus | null> {
    if (process.env.GRAVITYBOX_PROBE_LS === 'false') return null;
    const now = Date.now();
    const forceRefresh = options.forceRefresh === true;
    const identityOnly = !forceRefresh && options.identityOnly === true;
    if (fetchImpl === globalThis.fetch && !forceRefresh) {
      if (this.liveProbeCache && now < this.liveProbeCache.expiresAt) {
        return this.liveProbeCache.status;
      }
      if (identityOnly && this.identityProbeCache && now < this.identityProbeCache.expiresAt) {
        return this.identityProbeCache.status;
      }
    }
    if (fetchImpl === globalThis.fetch) {
      const activeFlight = forceRefresh
        ? this.inFlightForceProbe
        : identityOnly
          ? (this.inFlightForceProbe ?? this.inFlightProbe ?? this.inFlightIdentityProbe)
          : (this.inFlightForceProbe ?? this.inFlightProbe);
      if (activeFlight) return await activeFlight;
    }

    const doProbe = () => (this.probeLiveOnceOverride ?? probeLiveLanguageServerOnce)(this.target, fetchImpl, { ...options, identityOnly }, {
      modelQuotaFromNormalized,
      groupToQuotaGroup,
    });

    if (fetchImpl !== globalThis.fetch) {
      return await doProbe();
    }

    const startEpoch = this.runtimeCacheEpoch;
    const startGen = ++this.liveProbeGeneration;
    const probePromise = doProbe();
    if (forceRefresh) this.inFlightForceProbe = probePromise;
    else if (identityOnly) this.inFlightIdentityProbe = probePromise;
    else this.inFlightProbe = probePromise;
    try {
      const res = await probePromise;
      if (this.runtimeCacheEpoch === startEpoch && (forceRefresh || startGen === this.liveProbeGeneration)) {
        const entry = res !== null ? { status: res, expiresAt: Date.now() + 30_000 } : null;
        if (identityOnly) {
          this.identityProbeCache = entry;
        } else {
          this.liveProbeCache = entry;
          this.identityProbeCache = entry;
          if (!options.skipObserveEmit && res?.quota && (res.quota.models?.length || res.quota.quota_groups?.length)) {
            this.emitLiveQuotaObserved({
              accountEmail: res.email ?? null,
              subscriptionTier: res.quota.subscription_tier ?? null,
              environmentKind: 'local',
              environmentId: 'local',
              quota: res.quota,
            });
          }
        }
      }
      return res;
    } finally {
      if (forceRefresh) {
        if (this.inFlightForceProbe === probePromise) this.inFlightForceProbe = null;
      } else if (identityOnly) {
        if (this.inFlightIdentityProbe === probePromise) this.inFlightIdentityProbe = null;
      } else if (this.inFlightProbe === probePromise) {
        this.inFlightProbe = null;
      }
    }
  }

  private async readLocalSessionCredentials(options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
    expectedEmail?: string;
    strictSandboxGuard?: boolean;
  }): Promise<{ token: TokenData | null; email: string | null; conflict?: LocalSessionIdentityConflict }> {
    return readLocalSessionCredentialsFromHost(
      { stateDir: this.stateDir, target: this.target },
      options
    );
  }

  /**
   * 只读采集本机当前活跃会话凭据（仅当邮箱严格匹配 expectedEmail 且 refresh_token 非空时返回）。
   */
  async harvestActiveSessionTokenIfMatched(
    expectedEmail: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<{ token: TokenData; email: string } | null> {
    const expected = expectedEmail?.trim().toLowerCase();
    if (!expected) return null;
    const { token, email } = await this.readLocalSessionCredentials({
      ...options,
      expectedEmail,
      strictSandboxGuard: true,
    });
    if (!token || !token.refresh_token) return null;
    const resolvedEmail = (email || token.email || '').trim();
    if (!resolvedEmail || resolvedEmail.toLowerCase() !== expected) return null;
    return {
      token: token.email ? token : { ...token, email: resolvedEmail },
      email: resolvedEmail,
    };
  }

  /**
   * 仅当采集到的本机活跃会话邮箱严格匹配且 expiry_timestamp 比已存记录更新超过 60 秒时，更新账号凭据。
   */
  async harvestTokenForAccountId(
    id: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<Account | null> {
    const account = await this.getAccount(id);
    if (!account || !account.email) return null;
    const harvested = await this.harvestActiveSessionTokenIfMatched(account.email, options);
    if (!harvested || !harvested.token.refresh_token) return null;
    const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
    if (!Number.isFinite(harvested.token.expiry_timestamp) || harvested.token.expiry_timestamp <= currentExp + 60) {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const hasUsableAccess = Boolean(
      harvested.token.access_token
      && harvested.token.access_token !== 'pending_refresh'
      && harvested.token.expiry_timestamp > nowSec + 300,
    );
    await this.init();
    return this.withWriteLock(async () => {
      const current = await this.getAccount(id);
      if (!current || !current.email) return null;
      if (current.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return null;
      const latestExp = Number.isFinite(current.token?.expiry_timestamp) ? current.token.expiry_timestamp : 0;
      if (harvested.token.expiry_timestamp <= latestExp + 60) return null;
      current.token = {
        ...current.token,
        ...harvested.token,
        email: harvested.token.email || current.token.email || current.email,
        project_id: harvested.token.project_id ?? current.token.project_id ?? null,
        oauth_client_key: harvested.token.oauth_client_key ?? current.token.oauth_client_key ?? null,
        id_token: harvested.token.id_token ?? current.token.id_token ?? null,
      };
      const curHadMissing =
        current.quota_refresh_error_code === 'missing_oauth_client'
        || (typeof current.quota_refresh_error === 'string' && MISSING_OAUTH_CLIENT_PATTERN.test(current.quota_refresh_error.trim()));
      if (curHadMissing && hasUsableAccess) {
        current.quota_refresh_error = null;
        current.quota_refresh_error_code = null;
      }
      await this.saveAccount(current);
      return (await this.getAccount(current.id)) ?? current;
    });
  }

  /**
   * 提取当前系统/IDE真实登录态并存入账号池
   */
  async saveCurrentAccount(options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
  }): Promise<Account> {
    const homeDir = options?.homeDir ?? homedir();
    const isSandboxHome = homeDir !== homedir();
    let { token: extractedToken, email: extractedEmail, conflict } = await this.readLocalSessionCredentials(options);
    let extractedName: string | null = null;
    let liveQuota: QuotaData | null = null;

    // A live identity may disambiguate a keychain vs state.vscdb conflict, enrich the same account,
    // or provide the email for the active local session when state.vscdb is absent.
    const lsStatus = (!isSandboxHome && (extractedEmail || extractedToken || conflict))
      ? await this.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true })
      : null;

    if (conflict) {
      const liveLower = lsStatus?.email?.trim().toLowerCase() ?? '';
      const primaryLower = conflict.primaryEmail.trim().toLowerCase();
      const vscdbLower = conflict.vscdbEmail.trim().toLowerCase();
      if (liveLower && liveLower === primaryLower) {
        // Live language_server confirms the primary keychain credential belongs to the active session.
      } else if (liveLower && liveLower === vscdbLower && conflict.vscdbToken) {
        extractedToken = conflict.vscdbToken;
        extractedEmail = conflict.vscdbEmail;
      } else {
        throw new CodedAccountError(
          'session_identity_conflict',
          bt('accounts.err.session_identity_conflict', {
            keychainEmail: conflict.primaryEmail,
            vscdbEmail: conflict.vscdbEmail,
          })
        );
      }
    }

    if (lsStatus?.email && (!extractedEmail || lsStatus.email.trim().toLowerCase() === extractedEmail.trim().toLowerCase())) {
      extractedEmail = extractedEmail || lsStatus.email;
      extractedName = lsStatus.name || null;
      liveQuota = { ...lsStatus.quota, source: 'live' };
    }

    if (!extractedToken || !extractedToken.refresh_token) {
      throw new Error(bt('accounts.err.no_active_login'));
    }

    if (extractedEmail && !extractedToken.email) {
      extractedToken.email = extractedEmail;
    }

    const email = extractedEmail || extractedToken.email;
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || email.endsWith('@antigravity.user')) throw new Error(bt('accounts.err.cannot_verify_email'));

    const account = await this.upsertAccount({
      email,
      name: extractedName || undefined,
      refreshToken: extractedToken.refresh_token,
      accessToken: extractedToken.access_token,
      expiryTimestamp: extractedToken.expiry_timestamp,
      expiresIn: Math.max(0, extractedToken.expiry_timestamp - Math.floor(Date.now() / 1000)),
      projectId: extractedToken.project_id || undefined,
      isGcpTos: extractedToken.is_gcp_tos,
      idToken: extractedToken.id_token || undefined,
    });

    if (liveQuota) {
      if (account.quota) {
        const old = account.quota;
        const liveGroupsOk = (liveQuota.quota_groups?.length ?? 0) > 0;
        const resolvedTier = mergeSubscriptionTier(liveQuota.subscription_tier, old.subscription_tier, {
          allowFreeDowngrade: liveGroupsOk,
        });
        const freshGroups = normalizeStoredGroups(liveQuota.quota_groups, liveQuota.last_updated, 'live');
        const { groups, staleGroups } = mergeGroupsWithPrevious(
          freshGroups,
          normalizeStoredGroups(old.quota_groups, old.last_updated ?? liveQuota.last_updated),
          Date.now()
        );
        const { models, carriedCount } = mergeModelsWithPrevious(
          liveQuota.models.map(m => normalizedModelFromStored(m, 'live')),
          (old.models ?? []).map(m => normalizedModelFromStored(m))
        );
        const missingWindows = groups.flatMap(g =>
          g.buckets.filter(b => b.stale).map(b => ({ family: g.family, window: b.window }))
        );
        const staleSeconds = this.getConfiguredQuotaStaleSeconds();
        const baseState = this.getAccountQuotaOverview({ quota: { ...liveQuota, subscription_tier: resolvedTier } }).refreshState;
        const obsValues = [
          ...groups.map(g => g.observed_at),
          ...staleGroups.map(sg => sg.observed_at),
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
        const effectiveLastUpdated =
          staleGroups.length > 0 && obsValues.length > 0
            ? Math.floor(Math.min(...obsValues))
            : freshGroups.length === 0 && typeof old.last_updated === 'number' && old.last_updated > 0
              ? old.last_updated
              : liveQuota.last_updated;
        account.quota = {
          ...liveQuota,
          last_updated: effectiveLastUpdated,
          subscription_tier: resolvedTier,
          source: 'live',
          models: applyFamilyWindows(models, familyWindowsFromGroups(groups, Date.now(), staleSeconds)).map(modelQuotaFromNormalized),
          quota_groups: groups.map(groupToQuotaGroup),
          ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
          refresh_state: {
            ...baseState,
            complete: baseState.complete && staleGroups.length === 0,
            missingWindows,
            carriedGroups: staleGroups.length,
            carriedModels: carriedCount,
          },
        };
      } else {
        account.quota = liveQuota;
      }
      account.quota_refresh_error = null;
      account.quota_refresh_error_code = null;
      await this.saveAccount(account);
      if (account.quota) {
        this.emitLiveQuotaObserved({
          accountId: account.id,
          accountEmail: account.email,
          subscriptionTier: account.quota.subscription_tier ?? null,
          environmentKind: 'local',
          environmentId: 'local',
          quota: account.quota,
        });
      }
    }

    await this.setCurrentAccount(account.id);
    this.invalidateRuntimeCaches();
    return (await this.getAccount(account.id)) ?? account;
  }

  /**
   * 获取账号额度综合概览（包含 3 分组 5 桶详细百分比、相对倒计时、套餐与 13 模型明细）
   */
  getAccountQuotaOverview(
    account: Account | AccountSummary | { quota?: QuotaData | null },
    options?: { nowMs?: number; staleAfterSeconds?: number },
  ): QuotaOverview {
    return buildAccountQuotaOverview(account, {
      ...options,
      staleAfterSeconds: options?.staleAfterSeconds ?? this.getConfiguredQuotaStaleSeconds(),
    });
  }

  /**
   * 刷新指定账号的 OAuth Token 与配额数据 (支持三级端点容灾与双窗口熔合)
   */
  private async saveRefreshedAccount(
    account: Account,
    expectedRefresh = account.token.refresh_token,
    signal?: AbortSignal,
  ): Promise<{ account: Account; quotaPreservedFromDisk: boolean }> {
    signal?.throwIfAborted();
    const latest = await this.getAccount(account.id);
    if (!latest) throw new CodedAccountError('removed_stop_refresh', bt('accounts.err.removed_stop_refresh'));
    if (latest.token.refresh_token !== expectedRefresh) throw new CodedAccountError('credentials_updated', bt('accounts.err.credentials_updated'));
    // Refresh work runs in the background; keep remarks, order, flags and usage edited meanwhile.
    const toSave: Account = {
      ...latest,
      name: latest.name || account.name,
      token: account.token,
      quota: account.quota,
      quota_refresh_error: account.quota_refresh_error,
      quota_refresh_error_code: account.quota_refresh_error_code ?? null,
    };
    this.refreshSaveMeta.set(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true });
    signal?.throwIfAborted();
    const outResult: { savedAccount?: Account; quotaPreservedFromDisk?: boolean } = {};
    await this.saveAccount(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true, outResult });
    return {
      account: outResult.savedAccount ?? toSave,
      quotaPreservedFromDisk: outResult.quotaPreservedFromDisk === true,
    };
  }

  async refreshQuota(
    id?: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      prefetchedLiveStatus?: LiveLanguageServerStatus | null;
    }
  ): Promise<Account> {
    const checkContinue = () => {
      if (options?.shouldContinue && !options.shouldContinue()) {
        throw new AutoRefreshCancelledError();
      }
    };
    options?.signal?.throwIfAborted();
    checkContinue();
    const index = id ? null : await this.loadIndex();
    options?.signal?.throwIfAborted();
    checkContinue();
    const targetId = id || index?.current_account_id;
    if (!targetId) {
      throw new Error(bt('accounts.err.no_target_id'));
    }

    let inFlight = this.inFlightRefreshes.get(targetId);
    while (inFlight) {
      const currentInFlight = inFlight;
      checkContinue();
      try {
        const sig = options?.signal;
        if (!sig) return await currentInFlight.promise;
        return await new Promise<Account>((resolve, reject) => {
          const onAbort = () => reject(sig.reason instanceof Error ? sig.reason : new DOMException('Aborted', 'AbortError'));
          if (sig.aborted) {
            onAbort();
            return;
          }
          sig.addEventListener('abort', onAbort, { once: true });
          currentInFlight.promise.then(
            val => {
              sig.removeEventListener('abort', onAbort);
              resolve(val);
            },
            err => {
              sig.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        });
      } catch (error) {
        options?.signal?.throwIfAborted();
        checkContinue();
        const isCancelledError =
          error instanceof AutoRefreshCancelledError
          || (error instanceof Error && error.name === 'AbortError')
          || Boolean(currentInFlight.signal?.aborted)
          || Boolean(currentInFlight.shouldContinue && !currentInFlight.shouldContinue());
        if (currentInFlight.hasExternalCancellation && isCancelledError) {
          if (this.inFlightRefreshes.get(targetId) === currentInFlight) {
            this.inFlightRefreshes.delete(targetId);
          }
          inFlight = this.inFlightRefreshes.get(targetId);
          continue;
        }
        throw error;
      }
    }

    const refreshTracker: { expectedRefresh?: string } = {};
    const saveFencedErrorState = async (acc: Account) => {
      try {
        await this.saveRefreshedAccount(acc, refreshTracker.expectedRefresh);
      } catch (saveErr) {
        const saveCode = accountErrorCode(saveErr);
        if (saveCode !== 'credentials_updated' && saveCode !== 'removed_stop_refresh') {
          throw saveErr;
        }
      }
    };
    const job = (async () => {
      try {
        options?.signal?.throwIfAborted();
        checkContinue();
        const initialAccount = await this.getAccount(targetId);
        refreshTracker.expectedRefresh = initialAccount?.token?.refresh_token;
        options?.signal?.throwIfAborted();
        checkContinue();
        const account = await this.refreshQuotaFromProvider(
          targetId,
          fetchImpl,
          options?.signal,
          refreshTracker,
          options?.shouldContinue,
          options?.prefetchedLiveStatus,
        );
        options?.signal?.throwIfAborted();
        return account;
      } catch (error) {
        // 取消是用户意图，不是网络故障：不得把取消写成 quota_refresh_error，也不得落盘任何中间 token/配额。
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new DOMException('Aborted', 'AbortError');
        }
        if (error instanceof AutoRefreshCancelledError) throw error;
        if (options?.shouldContinue && !options.shouldContinue()) throw error;
        const errCode = accountErrorCode(error);
        if (errCode === 'credentials_updated' || errCode === 'deleted_stop_refresh' || errCode === 'removed_stop_refresh') {
          throw error;
        }
        const account = await this.getAccount(targetId);
        if (account) {
          if (refreshTracker.expectedRefresh !== undefined && account.token.refresh_token !== refreshTracker.expectedRefresh) {
            throw error;
          }
          if(error instanceof CloudQuotaAuthorityError && account.quota?.source!=='live') {
            if(account.quota && ((account.quota.models?.length ?? 0) > 0 || (account.quota.quota_groups?.length ?? 0) > 0)) {
              const rejectedDir = join(this.stateDir, 'quota-rejected');
              await atomicJson(join(rejectedDir, `${account.id}-${Date.now()}.json`), {at:new Date().toISOString(),accountId:account.id,reason:error.message,quota:account.quota});
              try {
                const files = (await readdir(rejectedDir)).filter(f => f.endsWith('.json')).sort();
                if (files.length > 20) {
                  for (const old of files.slice(0, files.length - 20)) {
                    await unlink(join(rejectedDir, old)).catch(() => {});
                  }
                }
              } catch {}
            }
            account.quota={models:[],quota_groups:[],last_updated:0,is_forbidden:false,subscription_tier:account.quota?.subscription_tier,model_forwarding_rules:{},source:'cloud',quota_warnings:['UNVERIFIED_CLOUD_SCOPE: '+error.message]};
          }
          if (errCode === 'missing_oauth_client') {
            const isActiveLiveError =
              error instanceof Error && error.message === bt('account_cloud.err.missing_oauth_client_active_live');
            if (isActiveLiveError) {
              const rawMsg = error.message;
              account.quota_refresh_error = sanitizeError(rawMsg, [
                account.token?.access_token,
                account.token?.refresh_token,
                account.token?.id_token,
              ]);
              account.quota_refresh_error_code = errCode;
              await saveFencedErrorState(account);
            } else {
              const hadMissingOAuthErr =
                account.quota_refresh_error_code === 'missing_oauth_client'
                || (typeof account.quota_refresh_error === 'string'
                  && MISSING_OAUTH_CLIENT_PATTERN.test(account.quota_refresh_error.trim()));
              if (hadMissingOAuthErr) {
                account.quota_refresh_error = null;
                account.quota_refresh_error_code = null;
                await saveFencedErrorState(account);
              }
            }
            throw error;
          }
          const rawMsg = error instanceof Error ? error.message : bt('accounts.err.refresh_failed_retry');
          account.quota_refresh_error = sanitizeError(rawMsg, [
            account.token?.access_token,
            account.token?.refresh_token,
            account.token?.id_token,
          ]);
          account.quota_refresh_error_code = errCode;
          await saveFencedErrorState(account);
        }
        throw error;
      }
    })();

    const inFlightEntry = {
      promise: job,
      hasExternalCancellation: Boolean(options?.shouldContinue || options?.signal),
      signal: options?.signal,
      shouldContinue: options?.shouldContinue,
    };
    this.inFlightRefreshes.set(targetId, inFlightEntry);
    try {
      return await job;
    } finally {
      if (this.inFlightRefreshes.get(targetId) === inFlightEntry) {
        this.inFlightRefreshes.delete(targetId);
      }
    }
  }

  private async refreshQuotaFromProvider(
    id: string | undefined,
    fetchImpl: typeof globalThis.fetch,
    signal?: AbortSignal,
    refreshTracker?: { expectedRefresh?: string },
    shouldContinue?: () => boolean,
    prefetchedLiveStatus?: LiveLanguageServerStatus | null,
  ): Promise<Account> {
    const checkContinue = () => {
      if (shouldContinue && !shouldContinue()) {
        throw new AutoRefreshCancelledError();
      }
    };
    signal?.throwIfAborted();
    checkContinue();
    const index = await this.loadIndex();
    signal?.throwIfAborted();
    checkContinue();
    const targetId = id || index.current_account_id;
    if (!targetId) throw new Error(bt('accounts.err.no_target_id'));
    const account = await this.getAccount(targetId);
    if (!account) throw new Error(bt('accounts.err.not_found_by_id', { id: targetId }));
    if (refreshTracker && refreshTracker.expectedRefresh === undefined) {
      refreshTracker.expectedRefresh = account.token?.refresh_token;
    }

    // 纯本地官方进程路径：仅读取当前运行中 Antigravity language_server（严格校验邮箱匹配，不回退云端私有接口）。
    signal?.throwIfAborted();
    checkContinue();
    const lsStatus = prefetchedLiveStatus !== undefined
      ? prefetchedLiveStatus
      : await this.probeLiveLanguageServer(fetchImpl, { forceRefresh: true, skipObserveEmit: true });
    signal?.throwIfAborted();
    checkContinue();
    const liveSummaryFailed = lsStatus?.quota?.refresh_state?.endpointsAttempted?.includes('live:RetrieveUserQuotaSummary') === true
      && lsStatus.quota.refresh_state?.endpointsSucceeded?.includes('live:RetrieveUserQuotaSummary') !== true
      && (lsStatus.quota.quota_groups?.length ?? 0) === 0;
    const emailMatchedLive = Boolean(
      lsStatus && account.email && lsStatus.email &&
      lsStatus.email.trim().toLowerCase() === account.email.trim().toLowerCase() &&
      (lsStatus.quota.models?.length ?? 0) > 0
    );

    if (emailMatchedLive) {
      const fresh = lsStatus!.quota;
      const old = account.quota;
      const allowFreeDowngrade =
        lsStatus!.accountType !== 'enterprise_vertex'
        && !liveSummaryFailed
        && lsStatus!.quota.refresh_state?.complete === true;
      const resolvedTier = mergeSubscriptionTier(fresh.subscription_tier, old?.subscription_tier, {
        allowFreeDowngrade,
      });
      const freshWithTier: QuotaData = { ...fresh, subscription_tier: resolvedTier };
      const freshState = this.getAccountQuotaOverview({ quota: freshWithTier }).refreshState;
      const freshGroups = normalizeStoredGroups(fresh.quota_groups, fresh.last_updated, 'live');
      const { groups, staleGroups } = mergeGroupsWithPrevious(
        freshGroups,
        normalizeStoredGroups(old?.quota_groups, old?.last_updated ?? fresh.last_updated), Date.now());
      const { models, carriedCount } = mergeModelsWithPrevious(
        fresh.models.map(model => normalizedModelFromStored(model, 'live')),
        (old?.models ?? []).map(model => normalizedModelFromStored(model)));
      const missingWindows = groups.flatMap(group => group.buckets.filter(bucket => bucket.stale)
        .map(bucket => ({ family: group.family, window: bucket.window })));
      const staleSeconds = this.getConfiguredQuotaStaleSeconds();
      const obsValues = [
        ...groups.map(g => g.observed_at),
        ...staleGroups.map(sg => sg.observed_at),
      ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      const effectiveLastUpdated =
        staleGroups.length > 0 && obsValues.length > 0
          ? Math.floor(Math.min(...obsValues))
          : freshGroups.length === 0 && typeof old?.last_updated === 'number' && old.last_updated > 0
            ? old.last_updated
            : fresh.last_updated;
      account.quota = { ...freshWithTier, last_updated: effectiveLastUpdated, source: 'live',
        models: applyFamilyWindows(models, familyWindowsFromGroups(groups, Date.now(), staleSeconds)).map(modelQuotaFromNormalized),
        quota_groups: groups.map(groupToQuotaGroup),
        ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
        refresh_state: { ...freshState, complete: freshState.complete && staleGroups.length === 0,
          missingWindows, carriedGroups: staleGroups.length, carriedModels: carriedCount },
      };
      account.quota_refresh_error = null;
      account.quota_refresh_error_code = null;
      if (lsStatus!.name && !account.name) account.name = lsStatus!.name;
      const expectedRefresh = refreshTracker?.expectedRefresh ?? account.token.refresh_token;
      try {
        const harvested = await this.harvestActiveSessionTokenIfMatched(account.email);
        const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
        if (
          harvested
          && harvested.token.refresh_token
          && Number.isFinite(harvested.token.expiry_timestamp)
          && harvested.token.expiry_timestamp > currentExp + 60
        ) {
          account.token = {
            ...account.token,
            ...harvested.token,
            email: harvested.token.email || account.token.email || account.email,
            project_id: harvested.token.project_id ?? account.token.project_id ?? null,
            oauth_client_key: harvested.token.oauth_client_key ?? account.token.oauth_client_key ?? null,
            id_token: harvested.token.id_token ?? account.token.id_token ?? null,
          };
        }
      } catch {}
      signal?.throwIfAborted();
      checkContinue();
      const saveOutcome = await this.saveRefreshedAccount(account, expectedRefresh, signal);
      const finalAccount = saveOutcome.account;
      if (refreshTracker) refreshTracker.expectedRefresh = finalAccount.token.refresh_token;
      // H-37: Do not re-emit or return rejected stale local quota when disk already held a newer snapshot.
      if (!saveOutcome.quotaPreservedFromDisk && finalAccount.quota) {
        this.emitLiveQuotaObserved({
          accountId: finalAccount.id,
          accountEmail: finalAccount.email,
          subscriptionTier: finalAccount.quota.subscription_tier ?? resolvedTier ?? null,
          environmentKind: 'local',
          environmentId: 'local',
          quota: finalAccount.quota,
        });
      }
      return finalAccount;
    }

    if (!account.token?.refresh_token) {
      throw new CodedAccountError('missing_refresh_token', bt('account_cloud.err.missing_refresh_token'));
    }
    signal?.throwIfAborted();
    checkContinue();
    const desktopEmail = await this.detectCurrentAntigravityEmail({ liveEmailHint: lsStatus?.email ?? null }).catch(() => null);
    signal?.throwIfAborted();
    checkContinue();
    if (desktopEmail && account.email && desktopEmail.trim().toLowerCase() === account.email.trim().toLowerCase()) {
      throw new CodedAccountError('missing_oauth_client', bt('account_cloud.err.missing_oauth_client_active_live'));
    }
    throw new CodedAccountError('missing_oauth_client', bt('account_cloud.err.missing_oauth_client'));
  }

  /**
   * 刷新账号池当前在线（本机 live）账号配额，离线备用账号保留快照并在切换后自动更新
   */
  async refreshAllQuotas(
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      onAccountUpdated?: (account: Account, done: number, total: number) => void;
    }
  ): Promise<{ accounts: Account[]; failures: { id: string; message: string }[]; skippedStandby: number }> {
    const canContinue = () => !options?.shouldContinue || options.shouldContinue();
    options?.signal?.throwIfAborted();
    if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
    const index = await this.loadIndex();
    options?.signal?.throwIfAborted();
    if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
    const activeId = index.current_account_id;
    const enabledAccounts = index.accounts.filter(acc => !acc.disabled).sort((a, b) => {
      const aActive = a.id === activeId ? 1 : 0;
      const bActive = b.id === activeId ? 1 : 0;
      return bActive - aActive;
    });
    let liveStatus: LiveLanguageServerStatus | null = null;
    let liveEmailLower: string | null = null;
    if (enabledAccounts.length > 0) {
      if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
      liveStatus = await this.probeLiveLanguageServer(fetchImpl, { forceRefresh: true, skipObserveEmit: true }).catch(() => null);
      options?.signal?.throwIfAborted();
      if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
      liveEmailLower = liveStatus?.email?.trim().toLowerCase() ?? null;
    }
    const resultsByIndex: Array<Account | undefined> = new Array(enabledAccounts.length);
    const failures: { id: string; message: string }[] = [];
    let skippedStandby = 0;
    let matchedAndRefreshedLive = false;
    const concurrency = fetchImpl === globalThis.fetch ? Math.min(5, Math.max(1, enabledAccounts.length)) : 1;
    let cursor = 0;
    let completed = 0;
    // H-39: Isolate per-account read/refresh errors inside try/catch and await all workers via Promise.allSettled.
    await Promise.allSettled(Array.from({ length: concurrency }, async () => {
      while (cursor < enabledAccounts.length) {
        if (options?.signal?.aborted || !canContinue()) break;
        const slot = cursor++;
        const accMeta = enabledAccounts[slot]!;
        try {
          const saved = await this.getAccount(accMeta.id);
          if (options?.signal?.aborted || !canContinue()) break;
          if (saved) {
            const matchesLive = Boolean(liveEmailLower && saved.email?.trim().toLowerCase() === liveEmailLower);
            const isActiveByFallback = !liveEmailLower && accMeta.id === activeId;
            if (!matchesLive && !isActiveByFallback) {
              const hadMissingOAuthErr =
                saved.quota_refresh_error_code === 'missing_oauth_client'
                || (typeof saved.quota_refresh_error === 'string'
                  && MISSING_OAUTH_CLIENT_PATTERN.test(saved.quota_refresh_error.trim()));
              if (hadMissingOAuthErr) {
                saved.quota_refresh_error = null;
                saved.quota_refresh_error_code = null;
                await this.saveRefreshedAccount(saved, saved.token.refresh_token, options?.signal).catch(() => {});
              }
              skippedStandby += 1;
              completed += 1;
              options?.onAccountUpdated?.(saved, completed, enabledAccounts.length);
              continue;
            }
            if (matchesLive) {
              matchedAndRefreshedLive = true;
            }
          }
          if (options?.signal?.aborted || !canContinue()) break;
          const updated = await this.refreshQuota(accMeta.id, fetchImpl, {
            signal: options?.signal,
            ...(options?.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
            prefetchedLiveStatus: liveStatus,
          });
          resultsByIndex[slot] = updated;
          completed += 1;
          options?.onAccountUpdated?.(updated, completed, enabledAccounts.length);
        } catch (error) {
          if (options?.signal?.aborted) break;
          if (error instanceof AutoRefreshCancelledError || !canContinue()) break;
          completed += 1;
          failures.push({ id: accMeta.id, message: error instanceof Error ? error.message : bt('accounts.err.refresh_failed') });
        }
      }
    }));
    options?.signal?.throwIfAborted();
    if (!matchedAndRefreshedLive && liveStatus?.quota && (liveStatus.quota.models?.length || liveStatus.quota.quota_groups?.length)) {
      this.emitLiveQuotaObserved({
        accountEmail: liveStatus.email ?? null,
        subscriptionTier: liveStatus.quota.subscription_tier ?? null,
        environmentKind: 'local',
        environmentId: 'local',
        quota: liveStatus.quota,
      });
    }
    return { accounts: resultsByIndex.filter((a): a is Account => Boolean(a)), failures, skippedStandby };
  }

  private desktopEmailCache: { email: string | null; expiresAt: number } | null = null;
  private vscdbEmailCache: { sig: string; email: string | null } | null = null;

  /**
   * 探测本机 Antigravity 当前真实登录邮箱：
   * 1. 优先通过运行中 language_server RPC 探测；
   * 2. 若 language_server 未启动（如未打开工作区窗口），在宿主默认状态目录下回退读取 Antigravity state.vscdb 与 Keychain。
   */
  async detectCurrentAntigravityEmail(options?: { liveEmailHint?: string | null }): Promise<string | null> {
    if (options && options.liveEmailHint !== undefined) {
      if (options.liveEmailHint) return options.liveEmailHint;
    } else {
      const ls = await this.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true }).catch(() => null);
      if (ls?.email) return ls.email;
    }
    const isDefaultStateDir = pathsEqual(this.stateDir, defaultGravityBoxStateDir());
    if (!isDefaultStateDir) return null;
    const now = Date.now();
    if (this.desktopEmailCache && now < this.desktopEmailCache.expiresAt) {
      return this.desktopEmailCache.email;
    }
    let detected: string | null = null;
    const vscdbPath = join(this.target.profile, 'User', 'globalStorage', 'state.vscdb');
    const [vscStat, vscWalStat] = await Promise.all([
      lstat(vscdbPath).catch(() => null),
      lstat(`${vscdbPath}-wal`).catch(() => null),
    ]);
    const vscSig = vscStat ? `${vscStat.mtimeMs}:${vscStat.size}:${vscWalStat?.mtimeMs ?? 0}:${vscWalStat?.size ?? 0}` : 'missing';
    if (this.vscdbEmailCache && this.vscdbEmailCache.sig === vscSig) {
      detected = this.vscdbEmailCache.email;
    } else {
      const stateRows = vscStat
        ? await readAntigravityStateDb(vscdbPath, [...ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS])
        : new Map<string, string>();
      const vscdbEmail = decodeUserStatusEmail(stateRows.get(ANTIGRAVITY_VSCDB_KEYS.USER_STATUS));
      if (vscdbEmail && /^[^\s@]+@[^\s@]+$/.test(vscdbEmail)) {
        detected = vscdbEmail;
      }
      if (!detected) {
        const authStatusRaw = stateRows.get(ANTIGRAVITY_VSCDB_KEYS.AUTH_STATUS);
        if (authStatusRaw) {
          try {
            const parsed = JSON.parse(authStatusRaw);
            if (typeof parsed?.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(parsed.email)) {
              detected = parsed.email;
            }
          } catch {}
        }
      }
      this.vscdbEmailCache = { sig: vscSig, email: detected };
    }
    if (!detected) {
      try {
        const pass = await new SystemKeychainAdapter().readPassword('gemini', 'antigravity');
        const raw = decodeKeychainOauthPayload(pass);
        if (raw) {
          const parsed = JSON.parse(raw);
          const email = parsed?.token?.email || parsed?.id_token_email;
          if (typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email)) detected = email;
        }
      } catch {}
    }
    this.desktopEmailCache = { email: detected, expiresAt: now + 5000 };
    return detected;
  }

  /**
   * 列出所有账号及当前激活账号详情
   */
  async listAccounts(options?: { liveEmailHint?: string | null }): Promise<{
    active_account_id: string | null;
    active_account: Account | null;
    accounts: AccountSummary[];
    total: number;
    revision: string;
  }> {
    const index = await this.loadIndex();
    let effectiveActiveId = index.current_account_id;
    const detectedEmail = await this.detectCurrentAntigravityEmail(options).catch(() => null);
    if (detectedEmail) {
      const matched = index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
      effectiveActiveId = matched?.id ?? null;
    }
    const activeEntry = effectiveActiveId ? await this.peekAccountEntry(effectiveActiveId) : null;
    const activeAccount = activeEntry ? structuredClone(activeEntry.account) : null;
    const hasLocalOAuthClient = Boolean(getGoogleClientId() && getGoogleClientSecret());
    const listNowMs = Date.now();
    const accountsWithRevision = await Promise.all(index.accounts.map(async acc => {
      const entry = await this.peekAccountEntry(acc.id);
      const saved = entry?.account ?? null;
      const readiness = accountCredentialReadiness(saved ?? acc as Account, listNowMs / 1000);
      const standbyStatus = computeStandbyRefreshStatus(saved ?? acc, {
        isActive: acc.id === effectiveActiveId,
        hasLocalOAuthClient,
        nowMs: listNowMs,
      });
      const baseRevision = entry ? entry.revision : computeAccountRevision(acc);
      return {
        ...acc,
        quota: saved?.quota ?? null,
        quota_refresh_error: cleanAndLocalizeRefreshError(saved?.quota_refresh_error),
        quota_refresh_error_code: saved?.quota_refresh_error_code ?? acc.quota_refresh_error_code ?? null,
        revision: `${baseRevision}:${readiness.state}:${standbyStatus.mode}`,
        credentialReadiness: readiness,
        standbyRefreshStatus: standbyStatus,
        quota_last_updated: saved?.quota?.last_updated ?? 0,
      };
    }));
    // 确保当前激活账号始终排在第一位
    accountsWithRevision.sort((a, b) => {
      const aActive = a.id === effectiveActiveId ? 1 : 0;
      const bActive = b.id === effectiveActiveId ? 1 : 0;
      return bActive - aActive;
    });
    const activeRevision = activeEntry ? activeEntry.revision : '';
    const poolRevision = accountsWithRevision.map(a => a.revision).join(':');
    return {
      active_account_id: effectiveActiveId,
      active_account: activeAccount,
      accounts: accountsWithRevision,
      total: index.accounts.length,
      revision: createHash('sha256').update(activeRevision + ':' + poolRevision).digest('hex'),
    };
  }
}
