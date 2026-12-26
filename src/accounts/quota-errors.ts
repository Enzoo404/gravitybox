/**
 * 账号配额倒计时格式化、修订号指纹、错误码/凭据就绪度、设备档案与持久化结构适配。
 */

import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { bt } from '../i18n.js';
import type {
  Family,
  FamilyWindows,
  NormalizedGroup,
  NormalizedModel,
  QuotaSource,
  WindowStatus,
} from './quota-types.js';
import {
  classifyFamily,
  findGroupForModelByDescription,
  formatCountdown,
  normalizeResetTime,
  normalizeStoredGroups,
} from './quota-normalize.js';
import type {
  Account,
  AccountCredentialReadiness,
  AccountErrorCode,
  AccountSummary,
  DeviceProfile,
  ModelQuota,
  QuotaData,
  QuotaGroup,
} from './types.js';

export function parseExplicitExpiryTimestamp(rawExpiryTs: unknown, rawExpiryIso: unknown): number | undefined {
  if (typeof rawExpiryTs === 'number' && Number.isFinite(rawExpiryTs) && rawExpiryTs > 0) {
    return rawExpiryTs > 1e11 ? Math.floor(rawExpiryTs / 1000) : Math.floor(rawExpiryTs);
  }
  if (typeof rawExpiryTs === 'string' && /^\d+(\.\d+)?$/.test(rawExpiryTs.trim())) {
    const num = Number(rawExpiryTs.trim());
    if (Number.isFinite(num) && num > 0) {
      return num > 1e11 ? Math.floor(num / 1000) : Math.floor(num);
    }
  }
  if (typeof rawExpiryIso === 'string' && rawExpiryIso.trim()) {
    const ms = Date.parse(rawExpiryIso.trim());
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  return undefined;
}

export function pickNextReset(
  familyWindows: FamilyWindows,
  window: '5h' | 'weekly',
  nowMs: number,
): { family: Family; resetTime: string; resetCountdown: string } | null {
  let best: { family: Family; resetTime: string; resetCountdown: string } | null = null;
  for (const family of ['gemini', 'claude', 'argon', 'carbon'] as const) {
    const pair = familyWindows[family];
    if (!pair) continue;
    const status = window === '5h' ? pair.fiveHour : pair.weekly;
    if (!status?.known || status.stale || !status.resetTime) continue;
    const parsed = Date.parse(status.resetTime);
    if (Number.isNaN(parsed)) continue;
    if (!best || parsed < Date.parse(best.resetTime)) {
      best = { family, resetTime: status.resetTime, resetCountdown: formatResetCountdown(status.resetTime, nowMs) };
    }
  }
  return best;
}

export function familyLabel(family: Family): string {
  return family === 'gemini' ? 'Gemini' : family === 'claude' ? 'Claude/GPT' : family === 'argon' ? 'Argon' : family === 'carbon' ? 'Carbon' : bt('quota.family.other');
}

/**
 * 格式化相对时间倒计时（如 "6天 16小时后重置"、"1小时 25分后重置"、"即将重置"、"重置时间已过"）
 * nowMs 允许同一份载荷使用同一参考时刻，避免同屏倒计时出现多个值。
 */
export function formatResetCountdown(resetTime: string | number | null | undefined, nowMs: number = Date.now()): string {
  return formatCountdown(resetTime, nowMs, { preserveUnparsed: true });
}

/** 供应商英文描述中的倒计时（如 "it will fully refresh in 4 hours, 29 minutes."）统一按 reset_time 现算。 */
function formatResetDurationEn(resetTime: string | number | null | undefined, nowMs: number): string | null {
  if (!resetTime) return null;
  const tsMs = typeof resetTime === 'number'
    ? (resetTime < 1e11 ? resetTime * 1000 : resetTime)
    : Date.parse(resetTime);
  if (isNaN(tsMs)) return null;
  const diffMs = tsMs - nowMs;
  if (diffMs <= 0) return '0 minutes';
  const totalMin = Math.max(0, Math.floor(diffMs / 60000));
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (days > 0) return `${plural(days, 'day')}${hours || mins ? `, ${plural(hours, 'hour')}` : ''}`;
  if (hours > 0) return `${plural(hours, 'hour')}${mins ? `, ${plural(mins, 'minute')}` : ''}`;
  return plural(mins, 'minute');
}

/**
 * 把英文配额描述里冻结的倒计时句子替换为按同一参考时刻重算的值，其余英文原文保持不变。
 * 覆盖 "in 4 hours, 29 minutes" / "in 4 hours" / "in 29 minutes" / "in 2 days" 等形态。
 */
const REFRESH_RESET_DESC_RE =
  /(\bin\s+)(?:\d+\s*(?:days?|hours?|minutes?|seconds?))(?:\s*(?:,|and)?\s*\d+\s*(?:days?|hours?|minutes?|seconds?))*/i;

export function refreshResetDescription(
  description: string | null | undefined,
  resetTime: string | number | null | undefined,
  nowMs: number = Date.now()
): string | undefined {
  if (!description) return description ?? undefined;
  const fresh = formatResetDurationEn(resetTime, nowMs);
  if (!fresh) return description;
  if (!REFRESH_RESET_DESC_RE.test(description)) return description;
  return description.replace(REFRESH_RESET_DESC_RE, `$1${fresh}`);
}

/** 规范化与持久化配额结构转换（集中在 accounts 边界的适配层）。 */
export function modelQuotaFromNormalized(model: NormalizedModel): ModelQuota {
  return {
    ...model,
    reset_countdown: model.reset_time ? formatResetCountdown(model.reset_time) : '',
  } as ModelQuota;
}

export function groupToQuotaGroup(group: NormalizedGroup): QuotaGroup {
  return {
    ...(group.group_id ? { group_id: group.group_id } : {}),
    display_name: group.display_name,
    description: group.description,
    observed_at: group.observed_at ?? undefined,
    observedAt: group.observed_at ?? undefined,
    last_updated: group.observed_at ?? undefined,
    family: group.family,
    stale: group.stale,
    source: group.source,
    buckets: group.buckets.map(bucket => ({
      bucket_id: bucket.bucket_id,
      window: bucket.window,
      remaining_fraction: bucket.remaining_fraction ?? 0,
      remaining_fraction_known: bucket.remaining_fraction_known,
      percentage: bucket.percentage,
      reset_time: bucket.reset_time ?? '',
      display_name: bucket.display_name,
      description: bucket.description,
      ...(bucket.disabled === true ? { disabled: true } : {}),
      observed_at: bucket.observed_at ?? undefined,
      observedAt: bucket.observed_at ?? undefined,
      last_updated: bucket.observed_at ?? undefined,
      family: group.family,
      stale: bucket.stale,
      source: bucket.source,
    })),
  };
}

/** 已持久化 ModelQuota（旧数据可能没有 own_* 字段）→ NormalizedModel 容错读取。 */
export function normalizedModelFromStored(
  model: ModelQuota,
  fallbackSource: QuotaSource = 'cloud',
  groups: NormalizedGroup[] = [],
): NormalizedModel {
  const known = model.own_percentage_known ?? model.percentage_known === true;
  const ownPercentage = model.own_percentage_known !== undefined
    ? (model.own_percentage ?? null)
    : (model.percentage_known ? Math.round(model.percentage) : null);
  const displayName = model.display_name ?? null;
  const reclassified = classifyFamily({
    modelId: model.model_id ?? model.name,
    displayName,
    modelProvider: model.model_provider,
    modelOrAlias: model.model_or_alias,
  });
  let family: Family = !model.family || model.family === 'other' ? reclassified : model.family;
  if (family === 'other' && groups.length > 0) {
    const matchedGroup = findGroupForModelByDescription(
      { model_id: model.model_id ?? model.name, name: model.name, display_name: displayName },
      groups,
    );
    if (matchedGroup && (matchedGroup.family === 'gemini' || matchedGroup.family === 'claude')) {
      family = matchedGroup.family;
    }
  }
  const ownKnown = (model.own_percentage_known ?? known) && ownPercentage !== null
    && Number.isFinite(ownPercentage) && ownPercentage >= 0 && ownPercentage <= 100;
  const percentage = model.effective_known !== undefined
    ? (model.effective_percentage ?? null)
    : (model.percentage_known ? model.percentage : null);
  return {
    name: model.name,
    model_id: model.model_id ?? model.name,
    display_name: displayName,
    family,
    is_carbon: model.is_carbon ?? family === 'carbon',
    is_argon: model.is_argon ?? family === 'argon',
    disabled: typeof model.disabled === 'boolean' ? model.disabled
      : /(?:^|[-_])disabled(?:$|[-_])/i.test(model.model_id ?? model.name) ? true : null,
    model_or_alias: model.model_or_alias ?? null,
    ...(model.is_internal === true ? { is_internal: true } : {}),
    ...(model.model_provider ? { model_provider: model.model_provider } : {}),
    ...(model.deprecated === true ? { deprecated: true } : {}),
    ...(model.non_chat_specialized === true ? { non_chat_specialized: true } : {}),
    ...(model.in_model_selector !== undefined ? { in_model_selector: model.in_model_selector } : {}),
    ...(model.quota_bucket_name ? { quota_bucket_name: model.quota_bucket_name } : {}),
    own_percentage: ownKnown ? ownPercentage : null,
    own_percentage_known: ownKnown,
    // H-64: Only fall back to legacy `reset_time` when `own_reset_time` property is absent; preserve explicit `null`.
    own_reset_time: normalizeResetTime(model.own_reset_time !== undefined ? model.own_reset_time : model.reset_time),
    own_observed_at: model.own_observed_at ?? null,
    own_stale: model.own_stale ?? model.stale === true,
    family_5h: (model.family_5h ?? null) as WindowStatus | null,
    family_weekly: (model.family_weekly ?? null) as WindowStatus | null,
    percentage: percentage ?? 0,
    percentage_known: percentage !== null,
    effective_percentage: percentage,
    effective_known: percentage !== null,
    reset_time: model.reset_time ?? '',
    quota_bucket_id: model.quota_bucket_id,
    quota_source: model.quota_source ?? fallbackSource,
    stale: model.stale === true,
    supports_images: model.supports_images,
    supports_thinking: model.supports_thinking,
    thinking_budget: model.thinking_budget,
    recommended: model.recommended,
    max_tokens: model.max_tokens,
    max_output_tokens: model.max_output_tokens,
  };
}

/** 账号渲染指纹覆盖规范化配额快照（availability/disabled/own/family窗口/refresh_state/warnings）。 */
export function quotaSnapshotForRevision(quota: QuotaData | null | undefined): unknown {
  if (!quota) return null;
  const windowPart = (status: WindowStatus | null | undefined) => status
    ? [status.known ? '1' : '0', status.stale ? '1' : '0', status.remaining ?? '', status.resetTime ?? '', status.observedAt ?? '']
    : null;
  const sourceDefault: QuotaSource = quota.source === 'live' ? 'live' : 'cloud';
  let normalizedGroups: NormalizedGroup[] = [];
  try {
    normalizedGroups = normalizeStoredGroups(quota.quota_groups ?? [], quota.last_updated ?? 0, sourceDefault);
  } catch { /* ignore malformed groups during revision hash */ }
  const models = (quota.models ?? []).map(model => {
    let family: Family = model.family ?? 'other';
    let disabled = model.disabled === undefined ? null : model.disabled;
    let isArgon = model.is_argon === true;
    let ownKnown = model.own_percentage_known === true;
    let own = model.own_percentage ?? null;
    try {
      const normalized = normalizedModelFromStored(model, sourceDefault, normalizedGroups);
      family = normalized.family;
      disabled = normalized.disabled;
      isArgon = normalized.is_argon;
      ownKnown = normalized.own_percentage_known;
      own = normalized.own_percentage;
    } catch { /* 坏模型保持旧字段参与指纹 */ }
    return [
      model.model_id ?? model.name,
      model.display_name ?? model.name,
      family,
      isArgon ? '1' : '0',
      disabled === null ? 'n' : disabled ? 'd' : 'e',
      ownKnown ? '1' : '0', own,
      model.percentage_known ? '1' : '0', model.percentage,
      model.effective_known === true ? '1' : '0', model.effective_percentage ?? '',
      model.own_reset_time ?? '', model.reset_time ?? '', model.reset_countdown ?? '',
      model.own_observed_at ?? '', model.own_stale === true ? '1' : '0',
      windowPart(model.family_5h), windowPart(model.family_weekly),
      model.quota_bucket_name ?? '',
      model.is_internal === true ? '1' : '0',
      model.deprecated === true ? '1' : '0',
      model.non_chat_specialized === true ? '1' : '0',
      model.quota_source ?? '', model.stale === true ? '1' : '0',
    ];
  });
  const groups = (quota.quota_groups ?? []).map(group => [
    group.group_id ?? '',
    group.display_name,
    group.description ?? '',
    group.family ?? '',
    group.observed_at ?? '', group.source ?? '',
    group.stale === true ? '1' : '0',
    ...(group.buckets ?? []).flatMap(bucket => [
      bucket.bucket_id,
      bucket.window,
      bucket.disabled === true ? '1' : '0',
      bucket.remaining_fraction_known === false ? '0' : '1',
      bucket.remaining_fraction,
      bucket.reset_time ?? '',
      bucket.observed_at ?? '', bucket.source ?? '',
      bucket.stale === true ? '1' : '0',
    ]),
  ]);
  const refresh = quota.refresh_state ? [
    quota.refresh_state.complete ? '1' : '0',
    (quota.refresh_state.missingFamilies ?? []).join(','),
    (quota.refresh_state.missingWindows ?? []).map(item => `${item.family}:${item.window}`).join(','),
    quota.refresh_state.carriedGroups,
    quota.refresh_state.carriedModels ?? 0,
    quota.refresh_state.usedFallbackEndpoint ? '1' : '0',
  ] : null;
  return {
    quota_contract_v: 2,
    last_updated: quota.last_updated,
    tier: quota.subscription_tier ?? '',
    source: quota.source ?? '',
    models,
    groups,
    stale_groups: (quota.stale_groups ?? []).map(item => [item.name, item.observed_at]),
    refresh_state: refresh,
    quota_warnings: quota.quota_warnings ?? [],
  };
}

export function computeAccountRevision(account: Account | AccountSummary): string {
  const parts: string[] = [
    account.id,
    account.email,
    account.name ?? '',
    account.custom_label ?? '',
    account.disabled ? '1' : '0',
    account.quota_refresh_error ?? '',
  ];
  const snapshot = quotaSnapshotForRevision(account.quota);
  parts.push(snapshot ? JSON.stringify(snapshot) : '0');
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

export function toAccountSummary(account: Account, fallbackNowSec = Date.now() / 1000): AccountSummary {
  return {
    id: account.id,
    email: account.email,
    name: account.name,
    disabled: account.disabled ?? false,
    disabled_reason: account.disabled_reason,
    disabled_at: account.disabled_at,
    protected_models: account.protected_models ?? [],
    created_at: account.created_at ?? fallbackNowSec,
    last_used: account.last_used ?? fallbackNowSec,
    custom_label: account.custom_label,
    quota: account.quota,
    quota_refresh_error: account.quota_refresh_error,
    quota_refresh_error_code: account.quota_refresh_error_code ?? null,
    revision: computeAccountRevision(account),
    quota_last_updated: account.quota?.last_updated ?? 0,
  };
}

const ACCOUNT_ERROR_CODES = new Set<string>([
  'oauth_incomplete', 'oauth_no_credentials', 'oauth_verify_failed', 'oauth_unverified_email',
  'oauth_network', 'oauth_rate_limited', 'oauth_server_error', 'oauth_client_error',
  'missing_refresh_token', 'missing_oauth_client', 'refresh_failed',
  'no_access_token', 'token_invalid', 'token_no_access', 'token_network', 'invalid_id',
  'corrupt_file', 'conflict_modified', 'credentials_updated', 'deleted_stop_refresh',
  'removed_stop_refresh', 'not_found', 'invalid_refresh_token', 'missing_email',
  'name_too_long', 'identity_verify_failed', 'email_unverified', 'session_identity_conflict', 'http_3501', 'network',
]);

export class CodedAccountError extends Error {
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CodedAccountError';
    this.code = code;
  }
}

export function accountErrorCode(error: unknown): AccountErrorCode | null {
  if (error instanceof CodedAccountError) return error.code;
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && ACCOUNT_ERROR_CODES.has(code)) return code as AccountErrorCode;
  }
  return null;
}

const AUTH_REQUIRED_CODES = new Set<AccountErrorCode>(['refresh_failed', 'missing_refresh_token', 'token_invalid']);
const NON_AUTH_ERROR_CODES = new Set<AccountErrorCode>([
  'network', 'oauth_network', 'token_network', 'http_3501', 'missing_oauth_client',
  'oauth_rate_limited', 'oauth_server_error', 'oauth_client_error',
]);

const MISSING_OAUTH_CLIENT_STANDBY_BODY =
  'Google OAuth credentials are not configured, so standby accounts cannot refresh tokens in the background \\(optional credentials can be set in \\.env\\)'
  + '|未配置 Google OAuth 凭据，备用账号无法后台刷新 Token（可在 \\.env 中配置可选凭据）'
  + '|Credentials expired without background auto-refresh; switch to this account or re-save the current account to refresh quota'
  + '|登录凭据已过期（未配置后台自动续期），请切换至此账号或重新「保存当前账号」刷新配额'
  + '|Quota updates automatically after you switch to this account\\. Until then, refer to the last record and timer\\.'
  + '|切换并使用该账号后会自动更新最新额度；未切换前可参考上次记录和倒计时。';
const MISSING_OAUTH_CLIENT_ACTIVE_LIVE_BODY =
  'Current desktop account credentials expired without background auto-refresh; launch Antigravity and open a workspace so the language service is ready, then retry quota refresh'
  + '|当前桌面账号的登录凭据已过期（未配置后台自动续期），请启动 Antigravity 并打开工作区使语言服务就绪后再刷新配额'
  + '|Open Antigravity and enter any project to refresh the current account\'s quota\\.'
  + '|请先打开 Antigravity 并进入任意项目，即可刷新当前账号额度。';
const MISSING_OAUTH_CLIENT_STANDBY_PATTERN = new RegExp(`^(?:${MISSING_OAUTH_CLIENT_STANDBY_BODY})$`);
const MISSING_OAUTH_CLIENT_ACTIVE_LIVE_PATTERN = new RegExp(`^(?:${MISSING_OAUTH_CLIENT_ACTIVE_LIVE_BODY})$`);
export const MISSING_OAUTH_CLIENT_PATTERN = new RegExp(
  `^(?:${MISSING_OAUTH_CLIENT_STANDBY_BODY}|${MISSING_OAUTH_CLIENT_ACTIVE_LIVE_BODY})$`
);

export function accountCredentialReadiness(account: Account, now = Date.now() / 1000): AccountCredentialReadiness {
  const rawError = account.quota_refresh_error ?? '';
  const errorCode = account.quota_refresh_error_code ?? null;
  // Keep official HTTP 403 / #3501 license checks in 'ready' unless explicit auth failure also occurred.
  const isHttp403Only =
    /HTTP\s*403|\b3501\b|Official product license verification failed|官方产品许可校验未通过/i.test(rawError) &&
    !/invalid_grant|HTTP\s*401/i.test(rawError);
  // Missing local OAuth client config only blocks background auto-refresh; switching or re-saving still works.
  const isMissingOAuthClient = errorCode === 'missing_oauth_client' || MISSING_OAUTH_CLIENT_PATTERN.test(rawError.trim());
  const isKnownNonAuthCode = Boolean(errorCode && NON_AUTH_ERROR_CODES.has(errorCode));
  if ((errorCode && AUTH_REQUIRED_CODES.has(errorCode))
    || (!isKnownNonAuthCode && !isHttp403Only && !isMissingOAuthClient && /invalid_grant|授权.*(?:失效|过期)|重新(?:登录|授权|获取)|请重新添加|登录凭据(?:无法刷新|无效|已失效)|缺少登录凭据|re-?authoriz|sign in again|(?:refresh[_\s-]*token|access[_\s-]*token|token|credentials?|auth(?:orization)?|session|grant)[^.;]{0,24}expired|expired\s+(?:token|credentials?|session|grant)|HTTP\s*401|Unable to refresh login credentials|missing login credentials|please add this account again/i.test(rawError))) {
    return { state: 'needs_authorization', message: bt('account_quota.readiness.needs_auth') };
  }
  if (!account.token?.access_token || account.token.access_token === 'pending_refresh' || !Number.isFinite(account.token.expiry_timestamp) || account.token.expiry_timestamp <= now + 30) {
    return { state: 'needs_refresh', message: bt('account_quota.readiness.needs_refresh') };
  }
  return { state: 'ready', message: bt('account_quota.readiness.ready') };
}

const KNOWN_FAMILIES = new Set<Family>(['gemini', 'claude', 'argon', 'carbon', 'other']);

const STORED_QUOTA_ERROR_PATTERNS: Array<[RegExp, string]> = [
  [/^(?:Overall budget timed out; partial results saved|整体预算超时，已保存部分结果)$/, 'account_cloud.refresh_state.budget_timeout'],
  [/^(?:Overall quota refresh budget timed out|配额刷新整体预算超时)$/, 'account_cloud.err.budget_timeout'],
  [/^(?:Unable to retrieve quota for this account; previous record retained|未能取得此账号的配额，已保留上次记录)$/, 'account_cloud.err.no_quota_kept'],
  [/^(?:HTTP 403\s*(?:\(Official product license verification failed, error 3501; check this account in the official app\)|（官方产品许可校验未通过，错误码 3501；请在官方应用核对该账号状态）)|Official product license verification failed; check this account in the official app|官方产品许可校验未通过，请在官方应用核对该账号状态)$/, 'account_cloud.err.http_3501'],
  [/^(?:Project context returned no verifiable quota|项目上下文未返回可验证配额)$/, 'account_cloud.err.project_no_verifiable_quota'],
  [/^(?:This account is missing login credentials; please add it again|此账号缺少登录凭据，请重新添加)$/, 'account_cloud.err.missing_refresh_token'],
  [MISSING_OAUTH_CLIENT_ACTIVE_LIVE_PATTERN, 'account_cloud.err.missing_oauth_client_active_live'],
  [MISSING_OAUTH_CLIENT_STANDBY_PATTERN, 'account_cloud.err.missing_oauth_client'],
  [/^(?:Unable to refresh login credentials; please add this account again|登录凭据无法刷新，请重新添加此账号)$/, 'account_cloud.err.refresh_failed'],
  [/^(?:Token refresh rate limited; temporarily retaining last quota|Token 刷新触发限流，已暂留上次配额)$/, 'account_cloud.err.oauth_rate_limited'],
  [/^(?:Sign-in service temporarily unavailable; temporarily retaining last quota|登录服务暂不可用，已暂留上次配额)$/, 'account_cloud.err.oauth_server_error'],
  [/^(?:OAuth client configuration error; check client settings|OAuth 客户端配置有误，请核对客户端设置)$/, 'account_cloud.err.oauth_client_error'],
  [/^(?:Sign-in service did not return valid credentials|登录服务未返回有效凭据)$/, 'account_cloud.err.no_access_token'],
  [/^(?:Unable to reach the sign-in service; check your network and try again|无法连接登录服务，请检查网络后重试)$/, 'account_cloud.err.network'],
  [/^(?:Login credentials are invalid or expired; please obtain new ones|登录凭据无效或已失效，请重新获取)$/, 'accounts.err.token_invalid'],
  [/^(?:Unable to confirm Antigravity's live quota service; launch the official app first \(did not fall back to another environment's default quota\)|无法确认 Antigravity 实际配额服务，请先运行官方应用；未采用其他环境的默认配额)$/, 'accounts.err.provider_unverified'],
  [/^(?:Refresh failed; please try again later|刷新失败，请稍后重试)$/, 'accounts.err.refresh_failed_retry'],
  [/^(?:Refresh failed|刷新失败)$/, 'accounts.err.refresh_failed'],
  [/^(?:Local RPC timed out|本地 RPC 超时|Local quota check timed out|本地配额读取超时)$/, 'account_probe.err.rpc_timeout'],
  [/^(?:Read failed|读取失败)$/, 'account_cloud.reason.read_failed'],
  [/^(?:No quota window returned|未返回额度窗口)$/, 'account_cloud.reason.no_window'],
  [/^(?:Cancelled|已取消)$/, 'account_cloud.err.aborted'],
  [/^(?:Google sign-in was not completed; please sign in again|Google 授权未完成，请重新登录)$/, 'oauth.err.incomplete'],
  [/^(?:Unable to obtain saveable login credentials; please re-authorize|未取得可保存的登录凭据，请重新授权)$/, 'oauth.err.no_credentials'],
];

export function localizeStoredQuotaError(error: string): string {
  const trimmed = error.trim();
  for (const [pattern, key] of STORED_QUOTA_ERROR_PATTERNS) {
    if (pattern.test(trimmed)) return bt(key);
  }
  const missingFamMatch = trimmed.match(/^(.+?)\s+(?:quota not returned; previous record retained|配额未返回，已保留上次记录)$/);
  if (missingFamMatch && missingFamMatch[1]) {
    const labels = missingFamMatch[1]
      .split(/(?:,\s*|、)/)
      .map(part => {
        const clean = part.trim();
        return /^(?:其他|Other)$/i.test(clean) ? bt('quota.family.other') : clean;
      })
      .filter(Boolean)
      .join(bt('common.list_separator'));
    return bt('account_cloud.refresh_err.missing_families', { labels });
  }
  const authEmptyMatch = trimmed.match(/^(?:Official quota service returned no verifiable quota:\s*(.+?)\. Did not fall back to a synthetic 100% default|当前官方配额服务未返回可验证额度：(.+?)。未采用其他环境的 100% 默认值)$/);
  if (authEmptyMatch) {
    const rawReason = (authEmptyMatch[1] ?? authEmptyMatch[2] ?? '').trim();
    const localizedReason = rawReason
      .split(/(?:;\s*|；)/)
      .map(part => localizeStoredQuotaError(part.trim()))
      .filter(Boolean)
      .join(bt('common.sentence_separator'));
    return bt('account_cloud.err.authority_empty', { reason: localizedReason });
  }
  return error;
}

export function cleanAndLocalizeRefreshError(error: string | null | undefined): string | null {
  if (!error) return null;
  const trimmed = String(error).trim();
  if (!trimmed || /双周期|dual window/i.test(trimmed)) return null;
  return localizeStoredQuotaError(trimmed);
}

export function resolveStoredQuotaWarning(warning: string): { code: string; text: string } | null {
  if (warning.startsWith('REFRESH_BUDGET_TIMEOUT:')) return { code: 'REFRESH_BUDGET_TIMEOUT', text: bt('account_cloud.warn.budget_timeout') };
  if (warning.startsWith('FALLBACK_ENDPOINT:')) return { code: 'FALLBACK_ENDPOINT', text: bt('account_cloud.warn.fallback_endpoint') };
  if (warning.startsWith('NO_QUOTA:')) return { code: 'NO_QUOTA', text: bt('account_quota.warn.no_quota') };
  if (warning.startsWith('GROUPS_PARSE_FAILED:')) return { code: 'GROUPS_PARSE_FAILED', text: bt('account_quota.warn.groups_parse_failed') };
  if (warning.startsWith('ARGON_DISABLED:')) return { code: 'ARGON_DISABLED', text: bt('account_quota.warn.argon_disabled') };
  if (warning.startsWith('ARGON_MODEL_QUOTA:')) return { code: 'ARGON_MODEL_QUOTA', text: bt('account_cloud.warn.argon_model_quota') };
  if (warning.startsWith('ARGON_QUOTA_NOT_REPORTED:')) return { code: 'ARGON_QUOTA_NOT_REPORTED', text: bt('account_quota.warn.argon_not_reported') };
  if (warning.startsWith('ARGON_STALE:')) return { code: 'ARGON_STALE', text: bt('account_quota.warn.argon_stale') };
  if (warning.startsWith('NO_MODEL_RECORDS:')) return { code: 'NO_MODEL_RECORDS', text: bt('account_probe.warn.no_model_records') };
  if (warning.startsWith('MALFORMED_GROUPS:')) {
    const mg = warning.match(/^MALFORMED_GROUPS:\s*(?:Skipped\s+)?(\d+)\b/i);
    return { code: 'MALFORMED_GROUPS', text: mg?.[1] ? bt('account_quota.warn.malformed_groups', { count: Number(mg[1]) }) : warning };
  }
  if (warning.startsWith('MALFORMED_MODEL:')) {
    const mm = warning.match(/^MALFORMED_MODEL:(\d+):/);
    if (mm?.[1]) return { code: `MALFORMED_MODEL:${mm[1]}`, text: bt('account_quota.warn.malformed_model', { index: Number(mm[1]) }) };
  }
  if (warning.startsWith('MISSING_FAMILY:')) {
    const mf = warning.match(/^MISSING_FAMILY:([a-z0-9_-]+):\s*(.*)$/i);
    if (mf?.[1]) {
      const family = mf[1];
      const rest = mf[2] ?? '';
      const label = KNOWN_FAMILIES.has(family as Family) ? familyLabel(family as Family) : family;
      const key = /本轮未返回|not returned in this cycle/i.test(rest) ? 'account_cloud.warn.missing_family' : 'account_quota.warn.missing_family';
      return { code: `MISSING_FAMILY:${family}`, text: bt(key, { family, label }) };
    }
  }
  if (warning.startsWith('MISSING_WINDOW:')) {
    const mw = warning.match(/^MISSING_WINDOW:([a-z0-9_-]+):([a-z0-9_-]+):\s*(.*)$/i);
    if (mw?.[1] && mw[2]) {
      const family = mw[1];
      const windowName = mw[2];
      const rest = mw[3] ?? '';
      const label = KNOWN_FAMILIES.has(family as Family) ? familyLabel(family as Family) : family;
      const key = /窗口未返回|window not returned/i.test(rest) ? 'account_cloud.warn.missing_window' : 'account_quota.warn.missing_window';
      return { code: `MISSING_WINDOW:${family}:${windowName}`, text: bt(key, { family, window: windowName, label }) };
    }
  }
  if (warning.startsWith('CARRIED_GROUPS:')) {
    const cg = warning.match(/^CARRIED_GROUPS:(\d+):\s*(.+?)\s*(?:carried over from last record|沿用上次记录)\s*$/);
    if (cg?.[1] && cg[2]) {
      const names = cg[2].split(/(?:,\s*|、)/).map(s => s.trim()).filter(Boolean).join(bt('common.list_separator'));
      return { code: 'CARRIED_GROUPS', text: bt('account_quota.warn.carried_groups', { count: Number(cg[1]), names }) };
    }
    return { code: 'CARRIED_GROUPS', text: warning };
  }
  if (warning.startsWith('CARRIED:')) {
    const cr = warning.match(/^CARRIED:(.+?):\s*(?:Carried over from last record\s*\(([^)]+)\)|沿用上次记录（([^）]+)）)\s*$/);
    if (cr?.[1]) {
      const name = cr[1].trim();
      const iso = (cr[2] ?? cr[3] ?? '').trim();
      return { code: `CARRIED:${name}`, text: bt('account_cloud.warn.carried', { name, iso }) };
    }
  }
  if (warning.startsWith('UNVERIFIED_CLOUD_SCOPE:')) {
    const detail = warning.slice('UNVERIFIED_CLOUD_SCOPE:'.length).trim();
    const localizedDetail = detail ? localizeStoredQuotaError(detail) : '';
    return {
      code: 'UNVERIFIED_CLOUD_SCOPE',
      text: localizedDetail ? `UNVERIFIED_CLOUD_SCOPE: ${localizedDetail}` : 'UNVERIFIED_CLOUD_SCOPE',
    };
  }
  return null;
}

export function generateDeviceProfile(): DeviceProfile {
  const hex = (len: number) => randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
  return {
    machine_id: hex(64),
    mac_machine_id: hex(64),
    dev_device_id: randomUUID(),
    sqm_id: `{${randomUUID().toUpperCase()}}`,
  };
}

export function sanitizeJsonString(raw: Buffer | string): string {
  let str = typeof raw === 'string' ? raw : raw.toString('utf8');
  // Strip UTF-8 BOM
  if (str.charCodeAt(0) === 0xfeff) {
    str = str.slice(1);
  }
  // Strip leading NUL bytes and control characters
  return str.replace(/^[\u0000\s]+/, '');
}
