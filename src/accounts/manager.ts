/**
 * AccountsManager 统一 facade：保持原型方法与测试猴补丁 100% 兼容，内部委托给各职责子模块。
 */

import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { applicationTarget, type ApplicationTarget } from '../application-target.js';
import { ReentrantMutex } from '../mutex.js';
import { withProcessLease } from '../process-lock.js';
import type { KeychainAdapter } from '../account-keychain.js';
import {
  exportAccountsBackupWithHost,
  importAccountsFromJsonWithHost,
  importAccountsFromLocalScanWithHost,
  type AccountBackupHost,
  type LocalAccountScanImportResult,
} from '../account-backup.js';
import {
  clearLiveEndpointCache,
  probeLiveLanguageServerOnce,
  type CloudProviderContext,
} from '../account-probe.js';
import { getGoogleClientId, getGoogleClientSecret } from '../account-cloud.js';
import {
  accountCredentialReadiness,
  cleanAndLocalizeRefreshError,
  computeAccountRevision,
} from './quota-errors.js';
import { buildAccountQuotaOverview } from './quota-overview.js';
import {
  computeAccountRemaining,
  fuseQuotaData,
} from './quota-remaining.js';
import { computeStandbyRefreshStatus } from './quota-standby.js';
import type {
  Account,
  AccountIndex,
  AccountSummary,
  AutoSwitchConfig,
  LiveLanguageServerStatus,
  QuotaData,
  QuotaOverview,
  TokenData,
  UpsertAccountInput,
} from './types.js';
import {
  getAccountById,
  initAccountsStorage,
  loadAccountsIndex,
  loadTombstones,
  peekAccountEntry,
  readConfiguredQuotaRefreshSettings,
  rebuildAccountsIndex,
  saveAccountToDisk,
  saveAccountsIndex,
  type AccountCacheEntry,
  type AccountTombstone,
  type AccountsStorageContext,
  type ConfigStaleCacheEntry,
  type IndexCacheEntry,
  type RefreshSaveMeta,
} from './manager-storage.js';
import {
  addAccountFromOAuthFlow,
  addAccountWithRefreshTokenFlow,
  deleteAccountById,
  renameAccountById,
  reorderAccountsList,
  setCurrentAccountTarget,
  syncRemoteObservedQuota,
  updateAccountAtomic,
  upsertAccountRecord,
  type AccountsLifecycleContext,
} from './manager-lifecycle.js';
import {
  getAutoSwitchConfigFromDisk,
  selectBestAccountWithPolicy,
  setAutoSwitchConfigOnDisk,
  type AccountsPolicyContext,
  type AutoSwitchConfigPatch,
} from './manager-policy.js';
import {
  detectCurrentAntigravityEmailFromHost,
  harvestActiveSessionTokenIfMatched,
  harvestTokenForAccountId,
  probeLiveLanguageServerWithCache,
  saveCurrentAccountSession,
  type AccountsSessionContext,
  type DesktopEmailCacheEntry,
  type LiveProbeCacheEntry,
  type LiveQuotaObservedEvent,
  type VscdbEmailCacheEntry,
} from './manager-session.js';
import {
  refreshAllQuotasInPool,
  refreshQuotaForAccount,
  refreshQuotaFromProviderRecord,
  saveRefreshedAccountRecord,
  type AccountsRefreshContext,
  type InFlightRefreshEntry,
} from './manager-refresh.js';

export type { LiveQuotaObservedEvent };

export class AccountsManager {
  private target: ApplicationTarget;
  private accountsDir: string;
  private indexPath: string;
  private autoSwitchPath: string;
  private tombstonesPath: string;
  private reconciled = false;
  private reconciling = false;
  private dirReadyPromise: Promise<void> | null = null;
  private inFlightRefreshes = new Map<string, InFlightRefreshEntry>();
  private mutex = new ReentrantMutex();
  private liveProbeCache: LiveProbeCacheEntry | null = null;
  private identityProbeCache: LiveProbeCacheEntry | null = null;
  private runtimeCacheEpoch = 0;
  private liveProbeGeneration = 0;
  private inFlightProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private inFlightIdentityProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private inFlightForceProbe: Promise<LiveLanguageServerStatus | null> | null = null;
  private probeLiveOnceOverride?: typeof probeLiveLanguageServerOnce;
  private indexCache: IndexCacheEntry | null = null;
  private configStaleCache: ConfigStaleCacheEntry | null = null;
  private accountCache = new Map<string, AccountCacheEntry>();
  private accountFileDigests = new WeakMap<Account, string>();
  private refreshSaveMeta = new WeakMap<Account, RefreshSaveMeta>();
  private desktopEmailCache: DesktopEmailCacheEntry | null = null;
  private vscdbEmailCache: VscdbEmailCacheEntry | null = null;
  private onLiveQuotaObserved?: (event: LiveQuotaObservedEvent) => void;

  constructor(
    private stateDir: string,
    options: {
      providerContext?: CloudProviderContext;
      target?: ApplicationTarget;
      probeLiveOnce?: typeof probeLiveLanguageServerOnce;
    } = {},
  ) {
    this.target = options.target ?? applicationTarget();
    this.probeLiveOnceOverride = options.probeLiveOnce;
    this.accountsDir = join(stateDir, 'accounts');
    this.indexPath = join(stateDir, 'accounts.json');
    this.autoSwitchPath = join(stateDir, 'auto_switch.json');
    this.tombstonesPath = join(stateDir, 'accounts-deleted.json');
  }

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
    return this.mutex.run(
      () => withProcessLease(join(this.stateDir, 'accounts-write.lock'), action),
      { label: 'AccountsManager.writeLock' },
    );
  }

  public async runExclusive<T>(action: () => Promise<T>): Promise<T> {
    return this.withWriteLock(action);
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
    return readConfiguredQuotaRefreshSettings(this.createStorageContext());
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

  private createStorageContext(): AccountsStorageContext {
    return {
      stateDir: this.stateDir,
      accountsDir: this.accountsDir,
      indexPath: this.indexPath,
      tombstonesPath: this.tombstonesPath,
      getReconciled: () => this.reconciled,
      setReconciled: (v) => { this.reconciled = v; },
      getReconciling: () => this.reconciling,
      setReconciling: (v) => { this.reconciling = v; },
      getDirReadyPromise: () => this.dirReadyPromise,
      setDirReadyPromise: (v) => { this.dirReadyPromise = v; },
      getIndexCache: () => this.indexCache,
      setIndexCache: (v) => { this.indexCache = v; },
      getConfigStaleCache: () => this.configStaleCache,
      setConfigStaleCache: (v) => { this.configStaleCache = v; },
      accountCache: this.accountCache,
      accountFileDigests: this.accountFileDigests,
      refreshSaveMeta: this.refreshSaveMeta,
      withWriteLock: <T>(action: () => Promise<T>) => this.withWriteLock(action),
      init: () => this.init(),
      loadIndex: () => this.loadIndex(),
      rebuildIndex: () => this.rebuildIndex(),
      getAccount: (id, opts) => this.getAccount(id, opts),
    };
  }

  private createLifecycleContext(): AccountsLifecycleContext {
    return {
      stateDir: this.stateDir,
      accountsDir: this.accountsDir,
      indexPath: this.indexPath,
      tombstonesPath: this.tombstonesPath,
      accountCache: this.accountCache,
      accountFileDigests: this.accountFileDigests,
      clearIndexCache: () => { this.indexCache = null; },
      clearDesktopAndProbeCache: () => {
        this.desktopEmailCache = null;
        this.liveProbeCache = null;
      },
      withWriteLock: <T>(action: () => Promise<T>) => this.withWriteLock(action),
      init: () => this.init(),
      loadIndex: () => this.loadIndex(),
      saveIndex: (idx) => this.saveIndex(idx),
      getAccount: (id, opts) => this.getAccount(id, opts),
      saveAccount: (acc) => this.saveAccount(acc),
      upsertAccount: (data) => this.upsertAccount(data),
      getConfiguredQuotaStaleSeconds: () => this.getConfiguredQuotaStaleSeconds(),
      getAccountQuotaOverview: (acc) => this.getAccountQuotaOverview(acc),
      emitLiveQuotaObserved: (event) => this.emitLiveQuotaObserved(event),
    };
  }

  private createPolicyContext(): AccountsPolicyContext {
    return {
      autoSwitchPath: this.autoSwitchPath,
      init: () => this.init(),
      withWriteLock: <T>(action: () => Promise<T>) => this.withWriteLock(action),
      loadIndex: () => this.loadIndex(),
      getAccount: (id) => this.getAccount(id),
      getAutoSwitchConfig: () => this.getAutoSwitchConfig(),
      getAccountRemaining: (acc, model) => this.getAccountRemaining(acc, model),
      getConfiguredQuotaStaleSeconds: () => this.getConfiguredQuotaStaleSeconds(),
    };
  }

  private createSessionContext(): AccountsSessionContext {
    return {
      stateDir: this.stateDir,
      getTarget: () => this.target,
      getRuntimeCacheEpoch: () => this.runtimeCacheEpoch,
      nextLiveProbeGeneration: () => ++this.liveProbeGeneration,
      getLiveProbeGeneration: () => this.liveProbeGeneration,
      getLiveProbeCache: () => this.liveProbeCache,
      setLiveProbeCache: (entry) => { this.liveProbeCache = entry; },
      getIdentityProbeCache: () => this.identityProbeCache,
      setIdentityProbeCache: (entry) => { this.identityProbeCache = entry; },
      getInFlightProbe: () => this.inFlightProbe,
      setInFlightProbe: (p) => { this.inFlightProbe = p; },
      getInFlightIdentityProbe: () => this.inFlightIdentityProbe,
      setInFlightIdentityProbe: (p) => { this.inFlightIdentityProbe = p; },
      getInFlightForceProbe: () => this.inFlightForceProbe,
      setInFlightForceProbe: (p) => { this.inFlightForceProbe = p; },
      getProbeLiveOnceOverride: () => this.probeLiveOnceOverride,
      getDesktopEmailCache: () => this.desktopEmailCache,
      setDesktopEmailCache: (entry) => { this.desktopEmailCache = entry; },
      getVscdbEmailCache: () => this.vscdbEmailCache,
      setVscdbEmailCache: (entry) => { this.vscdbEmailCache = entry; },
      init: () => this.init(),
      withWriteLock: <T>(action: () => Promise<T>) => this.withWriteLock(action),
      getAccount: (id) => this.getAccount(id),
      saveAccount: (acc) => this.saveAccount(acc),
      upsertAccount: (data) => this.upsertAccount(data),
      setCurrentAccount: (id) => this.setCurrentAccount(id),
      invalidateRuntimeCaches: () => this.invalidateRuntimeCaches(),
      probeLiveLanguageServer: (fetchImpl, opts) => this.probeLiveLanguageServer(fetchImpl, opts),
      harvestActiveSessionTokenIfMatched: (email, opts) => this.harvestActiveSessionTokenIfMatched(email, opts),
      getConfiguredQuotaStaleSeconds: () => this.getConfiguredQuotaStaleSeconds(),
      getAccountQuotaOverview: (acc) => this.getAccountQuotaOverview(acc),
      emitLiveQuotaObserved: (event) => this.emitLiveQuotaObserved(event),
    };
  }

  private createRefreshContext(): AccountsRefreshContext {
    return {
      stateDir: this.stateDir,
      inFlightRefreshes: this.inFlightRefreshes,
      refreshSaveMeta: this.refreshSaveMeta,
      loadIndex: () => this.loadIndex(),
      getAccount: (id) => this.getAccount(id),
      saveAccount: (acc, opts) => this.saveAccount(acc, opts),
      saveRefreshedAccount: (acc, expectedRefresh, signal) => this.saveRefreshedAccount(acc, expectedRefresh, signal),
      refreshQuota: (id, fetchImpl, opts) => this.refreshQuota(id, fetchImpl, opts),
      refreshQuotaFromProvider: (id, fetchImpl, signal, tracker, shouldContinue, prefetched) =>
        this.refreshQuotaFromProvider(id, fetchImpl, signal, tracker, shouldContinue, prefetched),
      probeLiveLanguageServer: (fetchImpl, opts) => this.probeLiveLanguageServer(fetchImpl, opts),
      harvestActiveSessionTokenIfMatched: (email) => this.harvestActiveSessionTokenIfMatched(email),
      detectCurrentAntigravityEmail: (opts) => this.detectCurrentAntigravityEmail(opts),
      getConfiguredQuotaStaleSeconds: () => this.getConfiguredQuotaStaleSeconds(),
      getAccountQuotaOverview: (acc) => this.getAccountQuotaOverview(acc),
      emitLiveQuotaObserved: (event) => this.emitLiveQuotaObserved(event),
    };
  }

  private async loadTombstones(): Promise<AccountTombstone[]> {
    return loadTombstones(this.tombstonesPath);
  }

  async init(): Promise<void> {
    return initAccountsStorage(this.createStorageContext());
  }

  async loadIndex(): Promise<AccountIndex> {
    return loadAccountsIndex(this.createStorageContext());
  }

  async saveIndex(index: AccountIndex): Promise<void> {
    return saveAccountsIndex(this.createStorageContext(), index);
  }

  async rebuildIndex(): Promise<AccountIndex> {
    return rebuildAccountsIndex(this.createStorageContext());
  }

  private async peekAccountEntry(
    id: string,
    options?: { bypassCache?: boolean },
  ): Promise<{ account: Account; digest: string; revision: string } | null> {
    return peekAccountEntry(this.createStorageContext(), id, options);
  }

  async getAccount(id: string, options?: { bypassCache?: boolean }): Promise<Account | null> {
    return getAccountById(this.createStorageContext(), id, options);
  }

  async saveAccount(
    account: Account,
    options?: {
      expectedRefreshToken?: string;
      expectedFileDigest?: string;
      isRefreshUpdate?: boolean;
      outResult?: { savedAccount?: Account; quotaPreservedFromDisk?: boolean };
    },
  ): Promise<void> {
    return saveAccountToDisk(this.createStorageContext(), account, options);
  }

  async syncRemoteObservedQuota(
    accountId: string,
    remoteQuota: QuotaData | null | undefined,
    tier?: string | null,
    options?: { environmentId?: string | null },
  ): Promise<Account | null> {
    return syncRemoteObservedQuota(this.createLifecycleContext(), accountId, remoteQuota, tier, options);
  }

  async updateAccount<T>(id: string, mutate: (current: Account) => T | Promise<T>): Promise<{ account: Account; result: T }> {
    return updateAccountAtomic(this.createLifecycleContext(), id, mutate);
  }

  async renameAccount(id: string, name: string): Promise<Account> {
    return renameAccountById(this.createLifecycleContext(), id, name);
  }

  async upsertAccount(data: UpsertAccountInput): Promise<Account>;
  async upsertAccount(data: unknown): Promise<Account>;
  async upsertAccount(data: UpsertAccountInput | unknown): Promise<Account> {
    return upsertAccountRecord(this.createLifecycleContext(), data);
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

  async importAccountsFromJson(rawPaths: unknown): Promise<{
    imported: number;
    updated: number;
    skipped: Array<{ source: string; reason: string }>;
    expiredWithoutRefreshConfig: number;
  }> {
    return importAccountsFromJsonWithHost(this.createBackupHost(), rawPaths);
  }

  async importAccountsFromLocalScan(
    homeDir: string,
    options: { customPaths?: unknown; env?: NodeJS.ProcessEnv; dryRun?: boolean; scanToken?: string } = {},
  ): Promise<LocalAccountScanImportResult> {
    return importAccountsFromLocalScanWithHost(this.createBackupHost(), homeDir, options);
  }

  async exportAccountsBackup(
    targetPath: string,
    confirmed: boolean,
    accountIds?: string[],
  ): Promise<{ path: string; count: number }> {
    return exportAccountsBackupWithHost(this.createBackupHost(), targetPath, confirmed, accountIds);
  }

  async addAccountWithRefreshToken(
    raw: string,
    fetchImpl: typeof fetch = globalThis.fetch,
    options?: { signal?: AbortSignal; beforeCommit?: () => void },
  ): Promise<Account> {
    return addAccountWithRefreshTokenFlow(this.createLifecycleContext(), raw, fetchImpl, options);
  }

  async addAccountFromOAuth(
    token: { access_token: string; refresh_token: string; expires_in?: number; id_token?: string },
    signal: AbortSignal,
    fetchImpl: typeof fetch = globalThis.fetch,
    options?: { beforeCommit?: () => void },
  ): Promise<void> {
    return addAccountFromOAuthFlow(this.createLifecycleContext(), token, signal, fetchImpl, options);
  }

  async deleteAccount(id: string): Promise<boolean> {
    return deleteAccountById(this.createLifecycleContext(), id);
  }

  async reorderAccounts(ids: string[]): Promise<AccountIndex> {
    return reorderAccountsList(this.createLifecycleContext(), ids);
  }

  async setCurrentAccount(id: string, target?: 'app' | 'ide' | 'vscode' | 'all'): Promise<void> {
    return setCurrentAccountTarget(this.createLifecycleContext(), id, target);
  }

  fuseQuota(fetchAvailableModelsData: unknown, quotaSummaryData?: unknown): QuotaData {
    return fuseQuotaData(fetchAvailableModelsData, quotaSummaryData);
  }

  async getAutoSwitchConfig(): Promise<AutoSwitchConfig> {
    return getAutoSwitchConfigFromDisk(this.autoSwitchPath);
  }

  async setAutoSwitchConfig(config: AutoSwitchConfigPatch): Promise<AutoSwitchConfig> {
    return setAutoSwitchConfigOnDisk(this.createPolicyContext(), config);
  }

  async recordAutoSwitchChoice(accountId: string): Promise<void> {
    await this.setAutoSwitchConfig({ last_switched_id: accountId });
  }

  getAccountRemaining(account: Account, monitoredModel = 'all'): number | null {
    return computeAccountRemaining(account, monitoredModel, {
      staleAfterSeconds: this.getConfiguredQuotaStaleSeconds(),
    });
  }

  async selectBestAccount(
    config?: AutoSwitchConfigPatch,
    options?: { currentId?: string; currentEmail?: string; currentQuota?: QuotaData },
  ): Promise<{
    currentAccount: Account | null;
    bestCandidate: Account | null;
    shouldSwitch: boolean;
    reason: string;
  }> {
    return selectBestAccountWithPolicy(this.createPolicyContext(), config, options);
  }

  async probeLiveLanguageServer(
    fetchImpl: typeof fetch = globalThis.fetch,
    options: { forceRefresh?: boolean; identityOnly?: boolean; skipObserveEmit?: boolean } = {},
  ): Promise<LiveLanguageServerStatus | null> {
    return probeLiveLanguageServerWithCache(this.createSessionContext(), fetchImpl, options);
  }

  async harvestActiveSessionTokenIfMatched(
    expectedEmail: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<{ token: TokenData; email: string } | null> {
    return harvestActiveSessionTokenIfMatched(this.createSessionContext(), expectedEmail, options);
  }

  async harvestTokenForAccountId(
    id: string,
    options?: {
      keychain?: KeychainAdapter;
      homeDir?: string;
      appSupportDir?: string;
      profileDir?: string;
    },
  ): Promise<Account | null> {
    return harvestTokenForAccountId(this.createSessionContext(), id, options);
  }

  async saveCurrentAccount(options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
  }): Promise<Account> {
    return saveCurrentAccountSession(this.createSessionContext(), options);
  }

  getAccountQuotaOverview(
    account: Account | AccountSummary | { quota?: QuotaData | null },
    options?: { nowMs?: number; staleAfterSeconds?: number },
  ): QuotaOverview {
    return buildAccountQuotaOverview(account, {
      ...options,
      staleAfterSeconds: options?.staleAfterSeconds ?? this.getConfiguredQuotaStaleSeconds(),
    });
  }

  private async saveRefreshedAccount(
    account: Account,
    expectedRefresh = account.token.refresh_token,
    signal?: AbortSignal,
  ): Promise<{ account: Account; quotaPreservedFromDisk: boolean }> {
    return saveRefreshedAccountRecord(this.createRefreshContext(), account, expectedRefresh, signal);
  }

  async refreshQuota(
    id?: string,
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      prefetchedLiveStatus?: LiveLanguageServerStatus | null;
    },
  ): Promise<Account> {
    return refreshQuotaForAccount(this.createRefreshContext(), id, fetchImpl, options);
  }

  private async refreshQuotaFromProvider(
    id: string | undefined,
    fetchImpl: typeof globalThis.fetch,
    signal?: AbortSignal,
    refreshTracker?: { expectedRefresh?: string },
    shouldContinue?: () => boolean,
    prefetchedLiveStatus?: LiveLanguageServerStatus | null,
  ): Promise<Account> {
    return refreshQuotaFromProviderRecord(
      this.createRefreshContext(),
      id,
      fetchImpl,
      signal,
      refreshTracker,
      shouldContinue,
      prefetchedLiveStatus,
    );
  }

  async refreshAllQuotas(
    fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      onAccountUpdated?: (account: Account, done: number, total: number) => void;
    },
  ): Promise<{ accounts: Account[]; failures: { id: string; message: string }[]; skippedStandby: number }> {
    return refreshAllQuotasInPool(this.createRefreshContext(), fetchImpl, options);
  }

  async detectCurrentAntigravityEmail(options?: { liveEmailHint?: string | null }): Promise<string | null> {
    return detectCurrentAntigravityEmailFromHost(this.createSessionContext(), options);
  }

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
