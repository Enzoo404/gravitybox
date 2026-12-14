/**
 * 本机实时探测、桌面会话凭据采集（harvest）与当前账号保存逻辑。
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { bt } from '../i18n.js';
import type { ApplicationTarget } from '../application-target.js';
import { defaultGravityBoxStateDir, pathsEqual } from '../platform/index.js';
import {
  ANTIGRAVITY_DESKTOP_EMAIL_VSCDB_KEYS,
  ANTIGRAVITY_VSCDB_KEYS,
  decodeUserStatusEmail,
} from '../upstream/state-vscdb-schema.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  SystemKeychainAdapter,
  decodeKeychainOauthPayload,
  type KeychainAdapter,
} from '../account-keychain.js';
import {
  isUnifiedSessionFlagPresent,
  readLocalSessionCredentialsFromHost,
  type LocalSessionIdentityConflict,
} from '../account-session-reader.js';
import {
  mergeSubscriptionTier,
  probeLiveLanguageServerOnce,
  readAntigravityStateDb,
} from '../account-probe.js';
import {
  CodedAccountError,
  MISSING_OAUTH_CLIENT_PATTERN,
  groupToQuotaGroup,
  modelQuotaFromNormalized,
} from './quota-errors.js';
import { mergeLiveQuotaSnapshot } from './quota-standby.js';
import type {
  Account,
  LiveLanguageServerStatus,
  QuotaData,
  QuotaOverview,
  TokenData,
  UpsertAccountInput,
} from './types.js';

export interface LiveQuotaObservedEvent {
  accountId?: string | null;
  accountEmail?: string | null;
  subscriptionTier?: string | null;
  environmentKind: 'local' | 'ssh';
  environmentId?: string | null;
  quota: QuotaData;
  nowMs?: number;
}

export interface LiveProbeCacheEntry {
  status: LiveLanguageServerStatus;
  expiresAt: number;
}

export interface DesktopEmailCacheEntry {
  email: string | null;
  expiresAt: number;
}

export interface VscdbEmailCacheEntry {
  sig: string;
  email: string | null;
}

export interface AccountsSessionContext {
  stateDir: string;
  getTarget(): ApplicationTarget;
  getRuntimeCacheEpoch(): number;
  nextLiveProbeGeneration(): number;
  getLiveProbeGeneration(): number;
  getLiveProbeCache(): LiveProbeCacheEntry | null;
  setLiveProbeCache(entry: LiveProbeCacheEntry | null): void;
  getIdentityProbeCache(): LiveProbeCacheEntry | null;
  setIdentityProbeCache(entry: LiveProbeCacheEntry | null): void;
  getInFlightProbe(): Promise<LiveLanguageServerStatus | null> | null;
  setInFlightProbe(promise: Promise<LiveLanguageServerStatus | null> | null): void;
  getInFlightIdentityProbe(): Promise<LiveLanguageServerStatus | null> | null;
  setInFlightIdentityProbe(promise: Promise<LiveLanguageServerStatus | null> | null): void;
  getInFlightForceProbe(): Promise<LiveLanguageServerStatus | null> | null;
  setInFlightForceProbe(promise: Promise<LiveLanguageServerStatus | null> | null): void;
  getProbeLiveOnceOverride(): typeof probeLiveLanguageServerOnce | undefined;
  getDesktopEmailCache(): DesktopEmailCacheEntry | null;
  setDesktopEmailCache(entry: DesktopEmailCacheEntry | null): void;
  getVscdbEmailCache(): VscdbEmailCacheEntry | null;
  setVscdbEmailCache(entry: VscdbEmailCacheEntry | null): void;
  init(): Promise<void>;
  withWriteLock<T>(action: () => Promise<T>): Promise<T>;
  getAccount(id: string): Promise<Account | null>;
  saveAccount(account: Account): Promise<void>;
  upsertAccount(data: UpsertAccountInput): Promise<Account>;
  setCurrentAccount(id: string): Promise<void>;
  invalidateRuntimeCaches(): void;
  probeLiveLanguageServer(
    fetchImpl?: typeof fetch,
    options?: { forceRefresh?: boolean; identityOnly?: boolean; skipObserveEmit?: boolean },
  ): Promise<LiveLanguageServerStatus | null>;
  harvestActiveSessionTokenIfMatched(
    expectedEmail: string,
    options?: { keychain?: KeychainAdapter; homeDir?: string; appSupportDir?: string; profileDir?: string },
  ): Promise<{ token: TokenData; email: string } | null>;
  getConfiguredQuotaStaleSeconds(): number;
  getAccountQuotaOverview(account: { quota?: QuotaData | null }): QuotaOverview;
  emitLiveQuotaObserved(event: LiveQuotaObservedEvent): void;
}

/**
 * 探测运行中的 Antigravity language_server 本地 RPC 端口与 CSRF Token (双接口免密联动)
 */
export async function probeLiveLanguageServerWithCache(
  ctx: AccountsSessionContext,
  fetchImpl: typeof fetch = globalThis.fetch,
  options: { forceRefresh?: boolean; identityOnly?: boolean; skipObserveEmit?: boolean } = {},
): Promise<LiveLanguageServerStatus | null> {
  if (process.env.GRAVITYBOX_PROBE_LS === 'false') return null;
  const now = Date.now();
  const forceRefresh = options.forceRefresh === true;
  const identityOnly = !forceRefresh && options.identityOnly === true;
  if (fetchImpl === globalThis.fetch && !forceRefresh) {
    const liveCache = ctx.getLiveProbeCache();
    if (liveCache && now < liveCache.expiresAt) {
      return liveCache.status;
    }
    const idCache = ctx.getIdentityProbeCache();
    if (identityOnly && idCache && now < idCache.expiresAt) {
      return idCache.status;
    }
  }
  if (fetchImpl === globalThis.fetch) {
    const activeFlight = forceRefresh
      ? ctx.getInFlightForceProbe()
      : identityOnly
        ? (ctx.getInFlightForceProbe() ?? ctx.getInFlightProbe() ?? ctx.getInFlightIdentityProbe())
        : (ctx.getInFlightForceProbe() ?? ctx.getInFlightProbe());
    if (activeFlight) return await activeFlight;
  }

  const doProbe = () => (ctx.getProbeLiveOnceOverride() ?? probeLiveLanguageServerOnce)(
    ctx.getTarget(),
    fetchImpl,
    { ...options, identityOnly },
    { modelQuotaFromNormalized, groupToQuotaGroup },
  );

  if (fetchImpl !== globalThis.fetch) {
    return await doProbe();
  }

  const startEpoch = ctx.getRuntimeCacheEpoch();
  const startGen = ctx.nextLiveProbeGeneration();
  const probePromise = doProbe();
  if (forceRefresh) ctx.setInFlightForceProbe(probePromise);
  else if (identityOnly) ctx.setInFlightIdentityProbe(probePromise);
  else ctx.setInFlightProbe(probePromise);
  try {
    const res = await probePromise;
    if (ctx.getRuntimeCacheEpoch() === startEpoch && (forceRefresh || startGen === ctx.getLiveProbeGeneration())) {
      const entry = res !== null ? { status: res, expiresAt: Date.now() + 30_000 } : null;
      if (identityOnly) {
        ctx.setIdentityProbeCache(entry);
      } else {
        ctx.setLiveProbeCache(entry);
        ctx.setIdentityProbeCache(entry);
        if (!options.skipObserveEmit && res?.quota && (res.quota.models?.length || res.quota.quota_groups?.length)) {
          ctx.emitLiveQuotaObserved({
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
      if (ctx.getInFlightForceProbe() === probePromise) ctx.setInFlightForceProbe(null);
    } else if (identityOnly) {
      if (ctx.getInFlightIdentityProbe() === probePromise) ctx.setInFlightIdentityProbe(null);
    } else if (ctx.getInFlightProbe() === probePromise) {
      ctx.setInFlightProbe(null);
    }
  }
}

export async function readLocalSessionCredentials(
  ctx: Pick<AccountsSessionContext, 'stateDir' | 'getTarget'>,
  options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
    expectedEmail?: string;
    strictSandboxGuard?: boolean;
  },
): Promise<{ token: TokenData | null; email: string | null; conflict?: LocalSessionIdentityConflict }> {
  return readLocalSessionCredentialsFromHost(
    { stateDir: ctx.stateDir, target: ctx.getTarget() },
    options,
  );
}

/**
 * 只读采集本机当前活跃会话凭据（仅当邮箱严格匹配 expectedEmail 且 refresh_token 非空时返回）。
 */
export async function harvestActiveSessionTokenIfMatched(
  ctx: Pick<AccountsSessionContext, 'stateDir' | 'getTarget'>,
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
  const { token, email } = await readLocalSessionCredentials(ctx, {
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
export async function harvestTokenForAccountId(
  ctx: AccountsSessionContext,
  id: string,
  options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
  },
): Promise<Account | null> {
  const account = await ctx.getAccount(id);
  if (!account || !account.email) return null;
  const harvested = await ctx.harvestActiveSessionTokenIfMatched(account.email, options);
  if (!harvested || !harvested.token.refresh_token) return null;
  const currentExp = Number.isFinite(account.token?.expiry_timestamp) ? account.token.expiry_timestamp : 0;
  const slotChanged = Boolean(harvested.token.unified) !== Boolean(account.token?.unified);
  const hasFresherExpiry = Number.isFinite(harvested.token.expiry_timestamp) && harvested.token.expiry_timestamp > currentExp + 60;
  if (!hasFresherExpiry && !slotChanged) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const hasUsableAccess = Boolean(
    harvested.token.access_token
    && harvested.token.access_token !== 'pending_refresh'
    && harvested.token.expiry_timestamp > nowSec + 300,
  );
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const current = await ctx.getAccount(id);
    if (!current || !current.email) return null;
    if (current.email.trim().toLowerCase() !== account.email.trim().toLowerCase()) return null;
    const latestExp = Number.isFinite(current.token?.expiry_timestamp) ? current.token.expiry_timestamp : 0;
    const latestSlotChanged = Boolean(harvested.token.unified) !== Boolean(current.token?.unified);
    const latestFresher = Number.isFinite(harvested.token.expiry_timestamp) && harvested.token.expiry_timestamp > latestExp + 60;
    if (!latestFresher && !latestSlotChanged) return null;
    const nextTokenBase = latestFresher
      ? { ...current.token, ...harvested.token }
      : {
          ...current.token,
          refresh_token: harvested.token.refresh_token || current.token.refresh_token,
        };
    current.token = {
      ...nextTokenBase,
      email: harvested.token.email || current.token.email || current.email,
      project_id: harvested.token.project_id ?? current.token.project_id ?? null,
      oauth_client_key: harvested.token.oauth_client_key ?? current.token.oauth_client_key ?? null,
      id_token: harvested.token.id_token ?? current.token.id_token ?? null,
      ...(harvested.token.unified === true ? { unified: true } : { unified: undefined }),
    };
    const curHadMissing =
      current.quota_refresh_error_code === 'missing_oauth_client'
      || (typeof current.quota_refresh_error === 'string' && MISSING_OAUTH_CLIENT_PATTERN.test(current.quota_refresh_error.trim()));
    if (curHadMissing && hasUsableAccess) {
      current.quota_refresh_error = null;
      current.quota_refresh_error_code = null;
    }
    await ctx.saveAccount(current);
    return (await ctx.getAccount(current.id)) ?? current;
  });
}

/**
 * 提取当前系统/IDE真实登录态并存入账号池
 */
export async function saveCurrentAccountSession(
  ctx: AccountsSessionContext,
  options?: {
    keychain?: KeychainAdapter;
    homeDir?: string;
    appSupportDir?: string;
    profileDir?: string;
  },
): Promise<Account> {
  const homeDir = options?.homeDir ?? homedir();
  const isSandboxHome = homeDir !== homedir();
  let { token: extractedToken, email: extractedEmail, conflict } = await readLocalSessionCredentials(ctx, options);
  let extractedName: string | null = null;
  let liveQuota: QuotaData | null = null;

  // A live identity may disambiguate a keychain vs state.vscdb conflict, enrich the same account,
  // or provide the email for the active local session when state.vscdb is absent.
  const lsStatus = (!isSandboxHome && (extractedEmail || extractedToken || conflict))
    ? await ctx.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true })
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
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || email.endsWith('@antigravity.user')) {
    throw new Error(bt('accounts.err.cannot_verify_email'));
  }

  const account = await ctx.upsertAccount({
    email,
    name: extractedName || undefined,
    refreshToken: extractedToken.refresh_token,
    accessToken: extractedToken.access_token,
    expiryTimestamp: extractedToken.expiry_timestamp,
    expiresIn: Math.max(0, extractedToken.expiry_timestamp - Math.floor(Date.now() / 1000)),
    projectId: extractedToken.project_id || undefined,
    isGcpTos: extractedToken.is_gcp_tos,
    idToken: extractedToken.id_token || undefined,
    unified: extractedToken.unified === true,
  });

  if (liveQuota) {
    if (account.quota) {
      const old = account.quota;
      const liveGroupsOk = (liveQuota.quota_groups?.length ?? 0) > 0;
      const resolvedTier = mergeSubscriptionTier(liveQuota.subscription_tier, old.subscription_tier, {
        allowFreeDowngrade: liveGroupsOk,
      });
      const baseState = ctx.getAccountQuotaOverview({ quota: { ...liveQuota, subscription_tier: resolvedTier } }).refreshState;
      account.quota = mergeLiveQuotaSnapshot({
        fresh: liveQuota,
        previous: old,
        subscriptionTier: resolvedTier,
        baseRefreshState: baseState,
        staleSeconds: ctx.getConfiguredQuotaStaleSeconds(),
        nowMs: Date.now(),
        source: 'live',
      }).quota;
    } else {
      account.quota = liveQuota;
    }
    account.quota_refresh_error = null;
    account.quota_refresh_error_code = null;
    await ctx.saveAccount(account);
    if (account.quota) {
      ctx.emitLiveQuotaObserved({
        accountId: account.id,
        accountEmail: account.email,
        subscriptionTier: account.quota.subscription_tier ?? null,
        environmentKind: 'local',
        environmentId: 'local',
        quota: account.quota,
      });
    }
  }

  await ctx.setCurrentAccount(account.id);
  ctx.invalidateRuntimeCaches();
  return (await ctx.getAccount(account.id)) ?? account;
}

/**
 * 探测本机 Antigravity 当前真实登录邮箱：
 * 1. 优先通过运行中 language_server RPC 探测；
 * 2. 若 language_server 未启动（如未打开工作区窗口），在宿主默认状态目录下回退读取 Antigravity state.vscdb 与 Keychain。
 */
export async function detectCurrentAntigravityEmailFromHost(
  ctx: AccountsSessionContext,
  options?: { liveEmailHint?: string | null },
): Promise<string | null> {
  if (options && options.liveEmailHint !== undefined) {
    if (options.liveEmailHint) return options.liveEmailHint;
  } else {
    const ls = await ctx.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true }).catch(() => null);
    if (ls?.email) return ls.email;
  }
  const isDefaultStateDir = pathsEqual(ctx.stateDir, defaultGravityBoxStateDir());
  if (!isDefaultStateDir) return null;
  const now = Date.now();
  const desktopCache = ctx.getDesktopEmailCache();
  if (desktopCache && now < desktopCache.expiresAt) {
    return desktopCache.email;
  }
  let detected: string | null = null;
  const unifiedFlagActive = await isUnifiedSessionFlagPresent(join(homedir(), '.gemini')).catch(() => false);
  const tryReadKeychainEmail = async (accountName: string): Promise<string | null> => {
    try {
      const pass = await new SystemKeychainAdapter().readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, accountName);
      const raw = decodeKeychainOauthPayload(pass);
      if (raw) {
        const parsed = JSON.parse(raw) as { token?: { email?: unknown }; id_token_email?: unknown } | null;
        const email = parsed?.token?.email || parsed?.id_token_email;
        if (typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email)) return email;
      }
    } catch {}
    return null;
  };
  if (unifiedFlagActive) {
    detected = await tryReadKeychainEmail(ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
  }
  if (!detected) {
    const vscdbPath = join(ctx.getTarget().profile, 'User', 'globalStorage', 'state.vscdb');
    const [vscStat, vscWalStat] = await Promise.all([
      lstat(vscdbPath).catch(() => null),
      lstat(`${vscdbPath}-wal`).catch(() => null),
    ]);
    const vscSig = vscStat ? `${vscStat.mtimeMs}:${vscStat.size}:${vscWalStat?.mtimeMs ?? 0}:${vscWalStat?.size ?? 0}` : 'missing';
    const vscCache = ctx.getVscdbEmailCache();
    if (vscCache && vscCache.sig === vscSig) {
      detected = vscCache.email;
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
            const parsed = JSON.parse(authStatusRaw) as { email?: unknown } | null;
            if (typeof parsed?.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(parsed.email)) {
              detected = parsed.email;
            }
          } catch {}
        }
      }
      ctx.setVscdbEmailCache({ sig: vscSig, email: detected });
    }
  }
  if (!detected) {
    const accountsToTry = unifiedFlagActive
      ? [ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY]
      : [ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED];
    for (const accountName of accountsToTry) {
      detected = await tryReadKeychainEmail(accountName);
      if (detected) break;
    }
  }
  ctx.setDesktopEmailCache({ email: detected, expiresAt: now + 5000 });
  return detected;
}
