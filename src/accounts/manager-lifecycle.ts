/**
 * 账号生命周期管理：远端观测回写、原子修改、重命名、upsert、OAuth/RefreshToken 添加、删除与排序。
 */

import { readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bt } from '../i18n.js';
import { resolveOutboundFetch } from '../proxy.js';
import { commitAccountAndIndex, commitFileSet } from '../files.js';
import { unlinkWithRetry } from '../platform/index.js';
import { mergeSubscriptionTier } from '../account-probe.js';
import { getGoogleClientId, getGoogleClientSecret } from '../account-cloud.js';
import {
  CodedAccountError,
  MISSING_OAUTH_CLIENT_PATTERN,
  computeAccountRevision,
  generateDeviceProfile,
  parseExplicitExpiryTimestamp,
  sanitizeJsonString,
} from './quota-errors.js';
import { mergeLiveQuotaSnapshot } from './quota-standby.js';
import type {
  Account,
  AccountIndex,
  AccountSummary,
  QuotaData,
  QuotaOverview,
  UpsertAccountInput,
} from './types.js';
import { loadTombstones, type AccountCacheEntry } from './manager-storage.js';
import type { LiveQuotaObservedEvent } from './manager-session.js';

export interface AccountsLifecycleContext {
  stateDir: string;
  accountsDir: string;
  indexPath: string;
  tombstonesPath: string;
  accountCache: Map<string, AccountCacheEntry>;
  accountFileDigests: WeakMap<Account, string>;
  clearIndexCache(): void;
  clearDesktopAndProbeCache(): void;
  withWriteLock<T>(action: () => Promise<T>): Promise<T>;
  init(): Promise<void>;
  loadIndex(): Promise<AccountIndex>;
  saveIndex(index: AccountIndex): Promise<void>;
  getAccount(id: string, options?: { bypassCache?: boolean }): Promise<Account | null>;
  saveAccount(account: Account): Promise<void>;
  upsertAccount(data: UpsertAccountInput | unknown): Promise<Account>;
  getConfiguredQuotaStaleSeconds(): number;
  getAccountQuotaOverview(account: { quota?: QuotaData | null }): QuotaOverview;
  emitLiveQuotaObserved(event: LiveQuotaObservedEvent): void;
}

interface GoogleOAuthTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
}

interface GoogleUserInfoResponse {
  email?: unknown;
  name?: unknown;
  verified_email?: unknown;
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * 从在线 SSH 会话只读探测结果安全回写本机已保存账号的配额展示快照与订阅等级：
 * 绝不触碰 token、备注、排序等字段；仅当远端配额模型非空且时间更新鲜（或存在陈旧报错需清除）时落盘。
 */
export async function syncRemoteObservedQuota(
  ctx: AccountsLifecycleContext,
  accountId: string,
  remoteQuota: QuotaData | null | undefined,
  tier?: string | null,
  options?: { environmentId?: string | null },
): Promise<Account | null> {
  const id = String(accountId || '').trim();
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !remoteQuota || !Array.isArray(remoteQuota.models) || remoteQuota.models.length === 0) {
    return null;
  }
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const diskAccount = await ctx.getAccount(id);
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
    const baseRefreshState = remoteQuota.refresh_state ?? ctx.getAccountQuotaOverview({ quota: remoteQuota }).refreshState;
    const { quota: mergedQuota, complete: completeNow } = mergeLiveQuotaSnapshot({
      fresh: remoteQuota,
      previous: oldQuota,
      subscriptionTier: nextTier || undefined,
      baseRefreshState,
      staleSeconds: ctx.getConfiguredQuotaStaleSeconds(),
      nowMs,
      requireNonEmptyGroupsForComplete: true,
    });
    const toSave: Account = {
      ...diskAccount,
      quota: mergedQuota,
      quota_refresh_error: completeNow ? null : (diskAccount.quota_refresh_error ?? null),
      quota_refresh_error_code: completeNow ? null : (diskAccount.quota_refresh_error_code ?? null),
    };
    const accountPath = join(ctx.accountsDir, `${id}.json`);
    const index = await ctx.loadIndex();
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
    await commitAccountAndIndex(accountPath, toSave, ctx.indexPath, index);
    ctx.clearIndexCache();
    ctx.accountCache.delete(id);
    const nextDigest = createHash('sha256').update(JSON.stringify(toSave, null, 2) + '\n', 'utf8').digest('hex');
    ctx.accountFileDigests.set(toSave, nextDigest);
    ctx.emitLiveQuotaObserved({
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
export async function updateAccountAtomic<T>(
  ctx: AccountsLifecycleContext,
  id: string,
  mutate: (current: Account) => T | Promise<T>,
): Promise<{ account: Account; result: T }> {
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const current = await ctx.getAccount(id);
    if (!current) throw new Error(bt('accounts.err.not_found_by_id', { id }));
    const result = await mutate(current);
    await ctx.saveAccount(current);
    return { account: current, result };
  });
}

export async function renameAccountById(
  ctx: AccountsLifecycleContext,
  id: string,
  name: string,
): Promise<Account> {
  if (typeof name !== 'string' || name.trim().length > 80) throw new Error(bt('accounts.err.name_too_long'));
  return (await updateAccountAtomic(ctx, id, current => {
    current.name = name.trim() || current.email.split('@')[0] || current.email;
  })).account;
}

export async function upsertAccountRecord(
  ctx: AccountsLifecycleContext,
  rawInput: UpsertAccountInput | unknown,
): Promise<Account> {
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const data = asObjectRecord(rawInput) ?? {};
    const tokenObj = asObjectRecord(data.token);
    const index = await ctx.loadIndex();
    const assertSafeString = (val: unknown, maxLen: number): string | null | undefined => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val !== 'string') throw new Error(bt('accounts.err.invalid_id'));
      if (val.length > maxLen || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) {
        throw new Error(bt('accounts.err.invalid_id'));
      }
      return val;
    };
    const email = String(data.email ?? tokenObj?.email ?? data.id_token_email ?? '').trim();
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
    const refreshToken = assertSafeString(data.refreshToken ?? data.refresh_token ?? tokenObj?.refresh_token ?? tokenObj?.refreshToken, 16384) ?? undefined;
    const accessToken = assertSafeString(data.accessToken ?? data.access_token ?? tokenObj?.access_token ?? tokenObj?.accessToken, 16384) ?? undefined;
    const rawExpiresIn = data.expiresIn ?? data.expires_in ?? tokenObj?.expires_in ?? tokenObj?.expiresIn;
    const expiresIn = typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) ? Math.floor(rawExpiresIn) : undefined;
    const explicitExpiryTs = parseExplicitExpiryTimestamp(
      data.expiryTimestamp ?? data.expiry_timestamp ?? tokenObj?.expiry_timestamp ?? tokenObj?.expiryTimestamp,
      data.expiry ?? tokenObj?.expiry
    );
    const customLabel = assertSafeString(data.custom_label !== undefined ? data.custom_label : data.customLabel, 160);
    const name = assertSafeString(data.name, 160);
    const projectId = assertSafeString(
      data.projectId !== undefined
        ? data.projectId
        : (data.project_id !== undefined
          ? data.project_id
          : (tokenObj?.project_id !== undefined ? tokenObj.project_id : tokenObj?.projectId)),
      256
    );
    const oauthClientKey = assertSafeString(
      data.oauthClientKey !== undefined
        ? data.oauthClientKey
        : (data.oauth_client_key !== undefined
          ? data.oauth_client_key
          : (tokenObj?.oauth_client_key !== undefined ? tokenObj.oauth_client_key : tokenObj?.oauthClientKey)),
      256
    );
    const isGcpTos = data.isGcpTos !== undefined
      ? data.isGcpTos
      : (data.is_gcp_tos !== undefined
        ? data.is_gcp_tos
        : (tokenObj?.is_gcp_tos !== undefined ? tokenObj.is_gcp_tos : tokenObj?.isGcpTos));
    const idToken = assertSafeString(
      data.idToken !== undefined
        ? data.idToken
        : (data.id_token !== undefined
          ? data.id_token
          : (tokenObj?.id_token !== undefined ? tokenObj.id_token : tokenObj?.idToken)),
      32768
    );
    const rawUnified = data.unified !== undefined ? data.unified : tokenObj?.unified;
    const explicitUnified = typeof rawUnified === 'boolean' ? rawUnified : undefined;
    const tokenType = assertSafeString(data.token_type ?? data.tokenType ?? tokenObj?.token_type ?? tokenObj?.tokenType, 64) ?? undefined;

    if (existingSummary) {
      const existing = await ctx.getAccount(existingSummary.id, { bypassCache: true });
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
          ...(explicitUnified !== undefined
            ? (explicitUnified ? { unified: true } : { unified: undefined })
            : (!refreshTokenChanged && existing.token.unified === true ? { unified: true } : { unified: undefined })),
        },
      };
    } else {
      if (!refreshToken) throw new CodedAccountError('missing_refresh_token', bt('accounts.err.missing_refresh_token'));
      if (!email) throw new CodedAccountError('missing_email', bt('accounts.err.missing_email'));
      const id = (typeof data.id === 'string' && data.id && !byId) ? data.id : randomUUID();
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
          ...(explicitUnified === true ? { unified: true } : {}),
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

    await ctx.saveAccount(account);
    return account;
  });
}

export async function addAccountWithRefreshTokenFlow(
  ctx: AccountsLifecycleContext,
  raw: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  options?: { signal?: AbortSignal; beforeCommit?: () => void },
): Promise<Account> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const refreshToken = String(raw).trim();
  if (!refreshToken || refreshToken.length > 8192 || /[\r\n\x00]/.test(refreshToken)) {
    throw new CodedAccountError('invalid_refresh_token', bt('accounts.err.invalid_refresh_token'));
  }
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
  const token = (await tokenReply.json()) as GoogleOAuthTokenResponse | null;
  signal?.throwIfAborted();
  if (!token || typeof token.access_token !== 'string' || !token.access_token) {
    throw new CodedAccountError('token_no_access', bt('accounts.err.token_no_access'));
  }
  const identityReply = await outboundFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token.access_token}` }, signal: makeTimeoutSignal(),
  }).catch((err) => {
    if (signal?.aborted) throw err;
    throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
  });
  signal?.throwIfAborted();
  if (!identityReply.ok) throw new CodedAccountError('identity_verify_failed', bt('accounts.err.identity_verify_failed'));
  const identity = (await identityReply.json()) as GoogleUserInfoResponse | null;
  signal?.throwIfAborted();
  if (!identity || typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email === false) {
    throw new CodedAccountError('email_unverified', bt('accounts.err.email_unverified'));
  }
  const verifiedEmail = identity.email;
  const verifiedName = typeof identity.name === 'string' ? identity.name : undefined;
  const returnedRefresh = typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : refreshToken;
  const returnedIdToken = typeof token.id_token === 'string' ? token.id_token : undefined;
  // P1-07: 在账号写锁内先校验取消并进入不可取消 commit 阶段，防止取消后仍落盘账号。
  return ctx.withWriteLock(async () => {
    signal?.throwIfAborted();
    options?.beforeCommit?.();
    return ctx.upsertAccount({
      email: verifiedEmail,
      name: verifiedName,
      accessToken: token.access_token as string,
      refreshToken: returnedRefresh,
      expiresIn: Number(token.expires_in) || 3600,
      idToken: returnedIdToken,
    });
  });
}

export async function addAccountFromOAuthFlow(
  ctx: AccountsLifecycleContext,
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
  const identity = (await reply.json()) as GoogleUserInfoResponse | null;
  if (!identity || typeof identity.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity.email) || identity.verified_email !== true) {
    throw new CodedAccountError('oauth_unverified_email', bt('accounts.err.oauth_unverified_email'));
  }
  const verifiedEmail = identity.email;
  const verifiedName = typeof identity.name === 'string' ? identity.name : undefined;
  await ctx.init();
  await ctx.withWriteLock(async () => {
    signal.throwIfAborted();
    options?.beforeCommit?.();
    await ctx.upsertAccount({
      email: verifiedEmail,
      name: verifiedName,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresIn: Number(token.expires_in) || 3600,
      idToken: token.id_token,
    });
  });
}

export async function purgeLegacyRemovedSnapshots(stateDir: string, id: string, email: string): Promise<void> {
  const removedDir = join(stateDir, 'accounts-removed');
  const entries = await readdir(removedDir).catch(() => null);
  if (!entries) return;
  const emailLower = email.trim().toLowerCase();
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactLegacyFilenameRe = new RegExp(`^${escapedId}-\\d+(?:-[a-z0-9]+)?\\.json$`, 'i');
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const entryPath = join(removedDir, entry);
    let matched = false;
    let archivedAccount: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(sanitizeJsonString(await readFile(entryPath)));
      const parsedObj = asObjectRecord(parsed);
      const accObj = asObjectRecord(parsedObj?.account);
      if (accObj) {
        archivedAccount = accObj;
      }
    } catch {
      archivedAccount = null;
    }
    if (archivedAccount) {
      // H-30: When snapshot JSON is readable, determine ownership strictly by exact account.id or email.
      const archivedId = typeof archivedAccount.id === 'string' ? archivedAccount.id : '';
      const archivedEmail = typeof archivedAccount.email === 'string'
        ? archivedAccount.email.trim().toLowerCase()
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

export async function deleteAccountById(ctx: AccountsLifecycleContext, id: string): Promise<boolean> {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(bt('accounts.err.invalid_id'));
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const index = await ctx.loadIndex();
    const summary = index.accounts.find(item => item.id === id);
    const existing = await ctx.getAccount(id).catch(() => null);
    const email = existing?.email ?? summary?.email ?? '';
    const accountPath = join(ctx.accountsDir, `${id}.json`);
    const tombstones = (await loadTombstones(ctx.tombstonesPath))
      .filter(item => item.id !== id && (!email || item.email.toLowerCase() !== email.toLowerCase()));
    if (summary || existing) tombstones.push({ id, email, at: Math.floor(Date.now() / 1000) });
    index.accounts = index.accounts.filter(a => a.id !== id);
    if (index.current_account_id === id) index.current_account_id = null;
    await commitFileSet(join(ctx.stateDir, 'account-delete-commit.json'), [
      { path: ctx.tombstonesPath, after: JSON.stringify(tombstones.slice(-500), null, 2) + '\n' },
      { path: accountPath, after: null },
      { path: ctx.indexPath, after: JSON.stringify(index, null, 2) + '\n' },
    ]);
    ctx.clearIndexCache();
    ctx.accountCache.delete(id);
    await purgeLegacyRemovedSnapshots(ctx.stateDir, id, email).catch(() => {});
    return true;
  });
}

export async function reorderAccountsList(ctx: AccountsLifecycleContext, ids: string[]): Promise<AccountIndex> {
  return ctx.withWriteLock(async () => {
    const index = await ctx.loadIndex();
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
    await ctx.saveIndex(index);
    return index;
  });
}

export async function setCurrentAccountTarget(
  ctx: AccountsLifecycleContext,
  id: string,
  target?: 'app' | 'ide' | 'vscode' | 'all',
): Promise<void> {
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const index = await ctx.loadIndex();
    if (!index.accounts.some(a => a.id === id)) {
      throw new Error(bt('accounts.err.not_found_simple', { id }));
    }

    const now = Math.floor(Date.now() / 1000);
    const acc = await ctx.getAccount(id);
    if (acc) {
      acc.last_used = now;
      await ctx.saveAccount(acc);
    }

    const latest = await ctx.loadIndex();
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
    await ctx.saveIndex(latest);
    ctx.clearDesktopAndProbeCache();
  });
}
