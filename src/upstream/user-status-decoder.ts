import {
  applyFamilyWindows,
  buildArgonStatus,
  buildCarbonStatus,
  familyWindowsFromGroups,
  isExcludedFromStandaloneModelPool,
  mergeGroupSets,
  mergeModelCatalogues,
  normalizeLiveGroups,
  normalizeLiveModels,
  resolveModelsWithGroupDescriptions,
  type Family,
} from '../quota.js';
import {
  groupToQuotaGroup,
  modelQuotaFromNormalized,
  type LiveLanguageServerStatus,
  type ModelQuota,
  type QuotaData,
  type QuotaGroup,
} from '../account-quota.js';
import { sanitizeFallbackTierLabel } from '../pricing.js';
import { bt } from '../i18n.js';
import { LS_RPC_METHODS } from './ls-protocol.js';

interface RawUserTier {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  usesGcpTos?: unknown;
  userDefinedCloudaicompanionProject?: unknown;
}

interface RawPlanInfo {
  planName?: unknown;
  teamsTier?: unknown;
}

interface RawCascadeModelConfigData {
  clientModelConfigs?: unknown;
  client_model_configs?: unknown;
  clientModelSorts?: unknown;
  client_model_sorts?: unknown;
}

export interface RawUserStatusRecord {
  email?: unknown;
  name?: unknown;
  userTier?: RawUserTier;
  paidTier?: RawUserTier;
  planStatus?: { planInfo?: RawPlanInfo };
  g1Tier?: unknown;
  g1_tier?: unknown;
  cascadeModelConfigData?: RawCascadeModelConfigData;
  cloudaicompanionProject?: unknown;
  projectId?: unknown;
  userStatus?: RawUserStatusRecord;
}

function asUserStatusRecord(value: unknown): RawUserStatusRecord | null {
  if (!value || typeof value !== 'object') return null;
  return value as RawUserStatusRecord;
}

/**
 * Antigravity 官方 GetUserStatus / RetrieveUserQuotaSummary 协议解码器。
 * 供本机 LS 探测 (src/account-probe.ts) 与 SSH 远端 RPC (src/ssh-remote-rpc.ts) 共享，
 * 隔离上游字段命名、Enterprise Vertex 判定与套餐等级归一规则。
 */

export function isEnterpriseVertexUserStatus(userStatus: unknown): boolean {
  const rec = asUserStatusRecord(userStatus);
  const userTierId = typeof rec?.userTier?.id === 'string' ? rec.userTier.id : null;
  const userTierName = typeof rec?.userTier?.name === 'string' ? rec.userTier.name : null;
  return Boolean(
    userTierId === 'agy-business-paygo-tier' ||
    rec?.userTier?.usesGcpTos === true ||
    rec?.userTier?.userDefinedCloudaicompanionProject === true ||
    /agent platform|business|enterprise/i.test(userTierName || '')
  );
}

export function classifySubscriptionTierCandidate(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  const normalized = text.replace(/[_-]+/g, ' ');
  if (/ultra/i.test(text) || /\bultra\b/i.test(normalized)) return 'ULTRA';
  if (/enterprise/i.test(text) || /\benterprise\b/i.test(normalized)) return 'ENTERPRISE';
  if (/\b(?:business|team|teams|workspace)\b/i.test(normalized)) return 'TEAM';
  if (/\bplus\b/i.test(normalized)) return 'PLUS';
  if (/\b(?:pro|ai\s+premium)\b/i.test(normalized)) return 'PRO';
  if (/\b(?:free|starter|trial)\b/i.test(normalized)) return 'FREE';
  return '';
}

export function isFreeSubscriptionTier(raw: unknown): boolean {
  return classifySubscriptionTierCandidate(raw) === 'FREE';
}

export function isPaidSubscriptionTier(raw: unknown): boolean {
  const tier = classifySubscriptionTierCandidate(raw);
  return tier === 'ULTRA' || tier === 'ENTERPRISE' || tier === 'TEAM' || tier === 'PLUS' || tier === 'PRO';
}

/**
 * 解析 GetUserStatus 返回的订阅等级：
 * Google AI Ultra 消费级账号在 planStatus.planInfo.planName 中同样返回 "Pro"，
 * 真实 Ultra 身份位于 userStatus.userTier (id: "g1-ultra-tier", name: "Google AI Ultra") 或 g1Tier。
 */
export function resolveProbeSubscriptionTier(
  userStatus: unknown,
  isEnterpriseVertex = isEnterpriseVertexUserStatus(userStatus)
): string {
  const rec = asUserStatusRecord(userStatus);
  if (!rec) return '';
  const primaryCandidates = isEnterpriseVertex
    ? [
        rec.planStatus?.planInfo?.planName,
        rec.planStatus?.planInfo?.teamsTier,
        rec.paidTier?.id,
        rec.paidTier?.name,
      ]
    : [
        rec.userTier?.id,
        rec.userTier?.name,
        rec.g1Tier,
        rec.g1_tier,
        rec.paidTier?.id,
        rec.paidTier?.name,
      ];
  const fallbackCandidates = isEnterpriseVertex
    ? []
    : [
        rec.planStatus?.planInfo?.planName,
        rec.planStatus?.planInfo?.teamsTier,
      ];
  const lowConfidenceCandidates = isEnterpriseVertex ? [] : [rec.userTier?.description];
  if (primaryCandidates.some(v => typeof v === 'string' && /ultra/i.test(v))) {
    return 'ULTRA';
  }
  for (const candidate of primaryCandidates) {
    const resolved = classifySubscriptionTierCandidate(candidate);
    if (resolved) return resolved;
  }
  if (fallbackCandidates.some(v => typeof v === 'string' && /ultra/i.test(v))) {
    return 'ULTRA';
  }
  for (const candidate of fallbackCandidates) {
    const resolved = classifySubscriptionTierCandidate(candidate);
    if (resolved) return resolved;
  }
  for (const candidate of lowConfidenceCandidates) {
    const resolved = classifySubscriptionTierCandidate(candidate);
    if (resolved) return resolved;
  }
  const rawFallbackCandidates = isEnterpriseVertex
    ? primaryCandidates
    : [
        rec.userTier?.id,
        rec.userTier?.name,
        rec.g1Tier,
        rec.g1_tier,
        rec.paidTier?.id,
        rec.paidTier?.name,
        ...fallbackCandidates,
      ];
  for (const candidate of rawFallbackCandidates) {
    const cleaned = sanitizeFallbackTierLabel(candidate);
    if (cleaned) return cleaned;
  }
  return '';
}

/**
 * 合并实时/新探测到的套餐等级与历史落盘套餐：
 * - 新探测为空串/缺失（如瞬态未返回或企业 Vertex AI 缺省）时保留已保存的高阶套餐；
 * - 新探测明确返回 FREE 且本次刷新具备完整可信依据（allowFreeDowngrade !== false）时，允许从 PRO/ULTRA 正常降级为 FREE。
 */
export function mergeSubscriptionTier(
  freshTier: string | null | undefined,
  savedTier: string | null | undefined,
  options?: boolean | { allowFreeDowngrade?: boolean }
): string | null | undefined {
  const fresh = typeof freshTier === 'string' ? freshTier.trim() : '';
  const saved = typeof savedTier === 'string' ? savedTier.trim() : '';
  if (!fresh) return saved || freshTier;
  const allowFreeDowngrade =
    typeof options === 'boolean' ? options : options?.allowFreeDowngrade !== false;
  if (isFreeSubscriptionTier(fresh) && !allowFreeDowngrade) {
    return saved || 'FREE';
  }
  return fresh;
}

export function buildLiveProbeResultFromRpc(
  userStatusData: unknown,
  quotaSummaryData: unknown,
  mappers: {
    modelQuotaFromNormalized: (model: ReturnType<typeof applyFamilyWindows>[number]) => ModelQuota;
    groupToQuotaGroup: (group: ReturnType<typeof mergeGroupSets>[number]) => QuotaGroup;
  } = { modelQuotaFromNormalized, groupToQuotaGroup },
  options?: { sourcePrefix?: 'live' | 'remote_rpc'; quotaSummaryError?: string; projectId?: string | null }
): LiveLanguageServerStatus | null {
  try {
    const outer = asUserStatusRecord(userStatusData);
    const userStatus = asUserStatusRecord(outer?.userStatus ?? outer);
    if (!userStatus?.email) return null;
    const prefix = options?.sourcePrefix ?? 'live';
    const email = String(userStatus.email);
    const name = userStatus.name ? String(userStatus.name) : null;
    const userTierId = typeof userStatus.userTier?.id === 'string' ? userStatus.userTier.id : null;
    const userTierName = typeof userStatus.userTier?.name === 'string' ? userStatus.userTier.name : null;
    const isEnterpriseVertex = isEnterpriseVertexUserStatus(userStatus);
    const accountType: 'consumer' | 'enterprise_vertex' = isEnterpriseVertex ? 'enterprise_vertex' : 'consumer';
    const tier = resolveProbeSubscriptionTier(userStatus, isEnterpriseVertex);

    const observedAt = Math.floor(Date.now() / 1000);
    const cascadeData = userStatus.cascadeModelConfigData ?? {};
    const clientConfigs = cascadeData.clientModelConfigs || cascadeData.client_model_configs || [];
    const clientModelSorts = cascadeData.clientModelSorts ?? cascadeData.client_model_sorts;
    const groups = mergeGroupSets([normalizeLiveGroups(quotaSummaryData, observedAt)]);
    const models = resolveModelsWithGroupDescriptions(
      mergeModelCatalogues([normalizeLiveModels(clientConfigs, observedAt, { clientModelSorts })]),
      groups,
    );
    const windows = familyWindowsFromGroups(groups, Date.now());
    const applied = applyFamilyWindows(models, windows);
    const liveArgon = buildArgonStatus(applied, groups, windows, Date.now(), tier);
    const liveCarbon = buildCarbonStatus(applied, groups, windows, Date.now(), tier);
    const isIgnoredStandalone = (family: 'gemini' | 'claude' | 'argon' | 'carbon'): boolean =>
      (family === 'argon' && (liveArgon.mode === 'unified' || liveArgon.mode === 'disabled'))
      || (family === 'carbon' && (liveCarbon.mode === 'unified' || liveCarbon.mode === 'disabled'));
    const missingFamilies: Family[] = (['gemini', 'claude', 'argon', 'carbon'] as const).filter(family =>
      !isIgnoredStandalone(family)
      && models.some(model => model.family === family && !isExcludedFromStandaloneModelPool(model))
      && !groups.some(group => group.family === family && group.buckets.some(bucket => bucket.disabled !== true && bucket.remaining_fraction_known))
      && !((family === 'argon' || family === 'carbon') && models.some(m => m.family === family && !isExcludedFromStandaloneModelPool(m) && m.own_percentage_known && !m.own_stale)));
    // H-69: Validate each explicit standalone `other` pool individually by bucket/group name instead of letting any unrelated `other` group mask a missing pool.
    const validOtherPoolTokens = new Set<string>();
    for (const group of groups) {
      if (group.family !== 'other') continue;
      if (!group.buckets.some(bucket => bucket.disabled !== true && bucket.remaining_fraction_known)) continue;
      if (group.display_name?.trim()) validOtherPoolTokens.add(group.display_name.trim().toLowerCase());
      if (group.group_id?.trim()) validOtherPoolTokens.add(group.group_id.trim().toLowerCase());
      for (const b of group.buckets) {
        if (b.bucket_id?.trim()) validOtherPoolTokens.add(b.bucket_id.trim().toLowerCase());
        if (b.display_name?.trim()) validOtherPoolTokens.add(b.display_name.trim().toLowerCase());
      }
    }
    const hasMissingExplicitOther = models.some(model => {
      if (model.family !== 'other' || isExcludedFromStandaloneModelPool(model)) return false;
      const bucketName = typeof model.quota_bucket_name === 'string' ? model.quota_bucket_name.trim() : '';
      if (!bucketName) return false;
      if (model.own_percentage_known && !model.own_stale) return false;
      const needle = bucketName.toLowerCase();
      for (const token of validOtherPoolTokens) {
        if (token === needle || token.includes(needle) || needle.includes(token)) {
          return false;
        }
      }
      return true;
    });
    if (hasMissingExplicitOther) {
      missingFamilies.push('other');
    }
    const quotaData: QuotaData = {
      models: applied.map(mappers.modelQuotaFromNormalized),
      quota_groups: groups.map(mappers.groupToQuotaGroup),
      is_forbidden: false,
      subscription_tier: tier,
      last_updated: observedAt,
      model_forwarding_rules: {},
      source: 'live',
      refresh_state: {
        complete: Boolean(quotaSummaryData) && models.length > 0 && groups.length > 0 && missingFamilies.length === 0,
        endpointsAttempted: [`${prefix}:${LS_RPC_METHODS.GET_USER_STATUS}`, `${prefix}:${LS_RPC_METHODS.RETRIEVE_USER_QUOTA_SUMMARY}`],
        endpointsSucceeded: [
          `${prefix}:${LS_RPC_METHODS.GET_USER_STATUS}`,
          ...(quotaSummaryData ? [`${prefix}:${LS_RPC_METHODS.RETRIEVE_USER_QUOTA_SUMMARY}`] : []),
        ],
        missingFamilies,
        missingWindows: [],
        carriedGroups: 0,
        refreshedAt: observedAt,
        ...(options?.quotaSummaryError ? { error: options.quotaSummaryError } : {}),
        ...(typeof options?.projectId === 'string' && options.projectId.trim() ? { projectId: options.projectId.trim() } : {}),
      },
      quota_warnings: models.length === 0 ? [`NO_MODEL_RECORDS:${bt('account_probe.warn.no_model_records')}`] : undefined,
    };

    return {
      email,
      name,
      tier,
      accountType,
      userTierId,
      userTierName,
      quota: quotaData,
    };
  } catch {}
  return null;
}
