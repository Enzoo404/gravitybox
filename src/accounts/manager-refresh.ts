/**
 * 账号配额刷新编排：in-flight 去重、取消隔离、本地官方进程探测合并与池级批量刷新。
 */

import { join } from 'node:path';
import { bt } from '../i18n.js';
import { atomicJson, sanitizeError } from '../files.js';
import { pruneQuotaRejectedDirectory } from '../state-dir-retention.js';
import { CloudQuotaAuthorityError, mergeSubscriptionTier } from '../account-probe.js';
import {
  CodedAccountError,
  MISSING_OAUTH_CLIENT_PATTERN,
  accountErrorCode,
} from './quota-errors.js';
import { mergeLiveQuotaSnapshot } from './quota-standby.js';
import type {
  Account,
  AccountIndex,
  LiveLanguageServerStatus,
  QuotaData,
  QuotaOverview,
  TokenData,
} from './types.js';
import type { RefreshSaveMeta } from './manager-storage.js';
import type { LiveQuotaObservedEvent } from './manager-session.js';

export class AutoRefreshCancelledError extends Error {
  constructor() {
    super('auto refresh cancelled');
    this.name = 'AutoRefreshCancelledError';
  }
}

export interface InFlightRefreshEntry {
  promise: Promise<Account>;
  hasExternalCancellation: boolean;
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
}

export interface AccountsRefreshContext {
  stateDir: string;
  inFlightRefreshes: Map<string, InFlightRefreshEntry>;
  refreshSaveMeta: WeakMap<Account, RefreshSaveMeta>;
  loadIndex(): Promise<AccountIndex>;
  getAccount(id: string): Promise<Account | null>;
  saveAccount(
    account: Account,
    options?: {
      expectedRefreshToken?: string;
      expectedFileDigest?: string;
      isRefreshUpdate?: boolean;
      outResult?: { savedAccount?: Account; quotaPreservedFromDisk?: boolean };
    },
  ): Promise<void>;
  saveRefreshedAccount(
    account: Account,
    expectedRefresh?: string,
    signal?: AbortSignal,
  ): Promise<{ account: Account; quotaPreservedFromDisk: boolean }>;
  refreshQuota(
    id?: string,
    fetchImpl?: typeof globalThis.fetch,
    options?: {
      signal?: AbortSignal;
      shouldContinue?: () => boolean;
      prefetchedLiveStatus?: LiveLanguageServerStatus | null;
    },
  ): Promise<Account>;
  refreshQuotaFromProvider(
    id: string | undefined,
    fetchImpl: typeof globalThis.fetch,
    signal?: AbortSignal,
    refreshTracker?: { expectedRefresh?: string },
    shouldContinue?: () => boolean,
    prefetchedLiveStatus?: LiveLanguageServerStatus | null,
  ): Promise<Account>;
  probeLiveLanguageServer(
    fetchImpl?: typeof fetch,
    options?: { forceRefresh?: boolean; identityOnly?: boolean; skipObserveEmit?: boolean },
  ): Promise<LiveLanguageServerStatus | null>;
  harvestActiveSessionTokenIfMatched(
    expectedEmail: string,
  ): Promise<{ token: TokenData; email: string } | null>;
  detectCurrentAntigravityEmail(options?: { liveEmailHint?: string | null }): Promise<string | null>;
  getConfiguredQuotaStaleSeconds(): number;
  getAccountQuotaOverview(account: { quota?: QuotaData | null }): QuotaOverview;
  emitLiveQuotaObserved(event: LiveQuotaObservedEvent): void;
}

export async function saveRefreshedAccountRecord(
  ctx: AccountsRefreshContext,
  account: Account,
  expectedRefresh = account.token.refresh_token,
  signal?: AbortSignal,
): Promise<{ account: Account; quotaPreservedFromDisk: boolean }> {
  signal?.throwIfAborted();
  const latest = await ctx.getAccount(account.id);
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
  ctx.refreshSaveMeta.set(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true });
  signal?.throwIfAborted();
  const outResult: { savedAccount?: Account; quotaPreservedFromDisk?: boolean } = {};
  await ctx.saveAccount(toSave, { expectedRefreshToken: expectedRefresh, isRefreshUpdate: true, outResult });
  return {
    account: outResult.savedAccount ?? toSave,
    quotaPreservedFromDisk: outResult.quotaPreservedFromDisk === true,
  };
}

export async function refreshQuotaForAccount(
  ctx: AccountsRefreshContext,
  id?: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  options?: {
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
    prefetchedLiveStatus?: LiveLanguageServerStatus | null;
  },
): Promise<Account> {
  const checkContinue = () => {
    if (options?.shouldContinue && !options.shouldContinue()) {
      throw new AutoRefreshCancelledError();
    }
  };
  options?.signal?.throwIfAborted();
  checkContinue();
  const index = id ? null : await ctx.loadIndex();
  options?.signal?.throwIfAborted();
  checkContinue();
  const targetId = id || index?.current_account_id;
  if (!targetId) {
    throw new Error(bt('accounts.err.no_target_id'));
  }

  let inFlight = ctx.inFlightRefreshes.get(targetId);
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
        if (ctx.inFlightRefreshes.get(targetId) === currentInFlight) {
          ctx.inFlightRefreshes.delete(targetId);
        }
        inFlight = ctx.inFlightRefreshes.get(targetId);
        continue;
      }
      throw error;
    }
  }

  const refreshTracker: { expectedRefresh?: string } = {};
  const saveFencedErrorState = async (acc: Account) => {
    try {
      await ctx.saveRefreshedAccount(acc, refreshTracker.expectedRefresh);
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
      const initialAccount = await ctx.getAccount(targetId);
      refreshTracker.expectedRefresh = initialAccount?.token?.refresh_token;
      options?.signal?.throwIfAborted();
      checkContinue();
      const account = await ctx.refreshQuotaFromProvider(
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
      const account = await ctx.getAccount(targetId);
      if (account) {
        if (refreshTracker.expectedRefresh !== undefined && account.token.refresh_token !== refreshTracker.expectedRefresh) {
          throw error;
        }
        if (error instanceof CloudQuotaAuthorityError && account.quota?.source !== 'live') {
          if (account.quota && ((account.quota.models?.length ?? 0) > 0 || (account.quota.quota_groups?.length ?? 0) > 0)) {
            const rejectedDir = join(ctx.stateDir, 'quota-rejected');
            await atomicJson(join(rejectedDir, `${account.id}-${Date.now()}.json`), {
              at: new Date().toISOString(),
              accountId: account.id,
              reason: error.message,
              quotaSummary: {
                source: account.quota.source ?? 'unknown',
                subscription_tier: account.quota.subscription_tier ?? null,
                last_updated: account.quota.last_updated ?? 0,
                model_count: account.quota.models?.length ?? 0,
                group_count: account.quota.quota_groups?.length ?? 0,
              },
            }, undefined, { compact: true });
            await pruneQuotaRejectedDirectory(rejectedDir).catch(() => {});
          }
          account.quota = {
            models: [],
            quota_groups: [],
            last_updated: 0,
            is_forbidden: false,
            subscription_tier: account.quota?.subscription_tier,
            model_forwarding_rules: {},
            source: 'cloud',
            quota_warnings: ['UNVERIFIED_CLOUD_SCOPE: ' + error.message],
          };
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

  const inFlightEntry: InFlightRefreshEntry = {
    promise: job,
    hasExternalCancellation: Boolean(options?.shouldContinue || options?.signal),
    signal: options?.signal,
    shouldContinue: options?.shouldContinue,
  };
  ctx.inFlightRefreshes.set(targetId, inFlightEntry);
  try {
    return await job;
  } finally {
    if (ctx.inFlightRefreshes.get(targetId) === inFlightEntry) {
      ctx.inFlightRefreshes.delete(targetId);
    }
  }
}

export async function refreshQuotaFromProviderRecord(
  ctx: AccountsRefreshContext,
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
  const index = await ctx.loadIndex();
  signal?.throwIfAborted();
  checkContinue();
  const targetId = id || index.current_account_id;
  if (!targetId) throw new Error(bt('accounts.err.no_target_id'));
  const account = await ctx.getAccount(targetId);
  if (!account) throw new Error(bt('accounts.err.not_found_by_id', { id: targetId }));
  if (refreshTracker && refreshTracker.expectedRefresh === undefined) {
    refreshTracker.expectedRefresh = account.token?.refresh_token;
  }

  // 纯本地官方进程路径：仅读取当前运行中 Antigravity language_server（严格校验邮箱匹配，不回退云端私有接口）。
  signal?.throwIfAborted();
  checkContinue();
  const lsStatus = prefetchedLiveStatus !== undefined
    ? prefetchedLiveStatus
    : await ctx.probeLiveLanguageServer(fetchImpl, { forceRefresh: true, skipObserveEmit: true });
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
    const freshState = ctx.getAccountQuotaOverview({ quota: freshWithTier }).refreshState;
    account.quota = mergeLiveQuotaSnapshot({
      fresh: freshWithTier,
      previous: old,
      baseRefreshState: freshState,
      staleSeconds: ctx.getConfiguredQuotaStaleSeconds(),
      nowMs: Date.now(),
      source: 'live',
    }).quota;
    account.quota_refresh_error = null;
    account.quota_refresh_error_code = null;
    if (lsStatus!.name && !account.name) account.name = lsStatus!.name;
    const expectedRefresh = refreshTracker?.expectedRefresh ?? account.token.refresh_token;
    try {
      const harvested = await ctx.harvestActiveSessionTokenIfMatched(account.email);
      const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
      const harvestedUnified = harvested?.token?.unified === true;
      const currentUnified = account.token?.unified === true;
      const slotChanged = Boolean(harvested && harvestedUnified !== currentUnified);
      if (
        harvested
        && harvested.token.refresh_token
        && (
          slotChanged
          || (Number.isFinite(harvested.token.expiry_timestamp) && harvested.token.expiry_timestamp > currentExp + 60)
        )
      ) {
        account.token = {
          ...account.token,
          ...harvested.token,
          email: harvested.token.email || account.token.email || account.email,
          project_id: harvested.token.project_id ?? account.token.project_id ?? null,
          oauth_client_key: harvested.token.oauth_client_key ?? account.token.oauth_client_key ?? null,
          id_token: harvested.token.id_token ?? account.token.id_token ?? null,
          unified: harvestedUnified ? true : undefined,
        };
      }
    } catch {}
    signal?.throwIfAborted();
    checkContinue();
    const saveOutcome = await ctx.saveRefreshedAccount(account, expectedRefresh, signal);
    const finalAccount = saveOutcome.account;
    if (refreshTracker) refreshTracker.expectedRefresh = finalAccount.token.refresh_token;
    // H-37: Do not re-emit or return rejected stale local quota when disk already held a newer snapshot.
    if (!saveOutcome.quotaPreservedFromDisk && finalAccount.quota) {
      ctx.emitLiveQuotaObserved({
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
  const desktopEmail = await ctx.detectCurrentAntigravityEmail({ liveEmailHint: lsStatus?.email ?? null }).catch(() => null);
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
export async function refreshAllQuotasInPool(
  ctx: AccountsRefreshContext,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  options?: {
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
    onAccountUpdated?: (account: Account, done: number, total: number) => void;
  },
): Promise<{ accounts: Account[]; failures: { id: string; message: string }[]; skippedStandby: number }> {
  const canContinue = () => !options?.shouldContinue || options.shouldContinue();
  options?.signal?.throwIfAborted();
  if (!canContinue()) return { accounts: [], failures: [], skippedStandby: 0 };
  const index = await ctx.loadIndex();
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
    liveStatus = await ctx.probeLiveLanguageServer(fetchImpl, { forceRefresh: true, skipObserveEmit: true }).catch(() => null);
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
        const saved = await ctx.getAccount(accMeta.id);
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
              await ctx.saveRefreshedAccount(saved, saved.token.refresh_token, options?.signal).catch(() => {});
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
        const updated = await ctx.refreshQuota(accMeta.id, fetchImpl, {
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
    ctx.emitLiveQuotaObserved({
      accountEmail: liveStatus.email ?? null,
      subscriptionTier: liveStatus.quota.subscription_tier ?? null,
      environmentKind: 'local',
      environmentId: 'local',
      quota: liveStatus.quota,
    });
  }
  return { accounts: resultsByIndex.filter((a): a is Account => Boolean(a)), failures, skippedStandby };
}
