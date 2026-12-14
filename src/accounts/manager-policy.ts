/**
 * 智能轮换调度策略配置读写、阈值校验与最佳候选账号选择算法。
 */

import { readFile } from 'node:fs/promises';
import { bt } from '../i18n.js';
import { atomicJson } from '../files.js';
import { validateAccountPolicy } from '../account-policy.js';
import {
  resolveEffectiveMonitoredModel,
  subscriptionTierRank,
} from './quota-remaining.js';
import { evaluateStandbyCandidate } from './quota-standby.js';
import type {
  Account,
  AccountIndex,
  AutoSwitchConfig,
  QuotaData,
  StandbyCandidateEvaluation,
} from './types.js';

export type AutoSwitchConfigPatch = Partial<AutoSwitchConfig> & Record<string, unknown>;

export interface AccountsPolicyContext {
  autoSwitchPath: string;
  init(): Promise<void>;
  withWriteLock<T>(action: () => Promise<T>): Promise<T>;
  loadIndex(): Promise<AccountIndex>;
  getAccount(id: string): Promise<Account | null>;
  getAutoSwitchConfig(): Promise<AutoSwitchConfig>;
  getAccountRemaining(account: Account, monitoredModel?: string): number | null;
  getConfiguredQuotaStaleSeconds(): number;
}

export async function getAutoSwitchConfigFromDisk(autoSwitchPath: string): Promise<AutoSwitchConfig> {
  try {
    const raw = await readFile(autoSwitchPath, 'utf8');
    const parsed = JSON.parse(raw) as AutoSwitchConfigPatch;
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
      monitored_model: typeof parsed.monitored_model === 'string' ? parsed.monitored_model : 'all',
      candidate_account_ids: Array.isArray(parsed.candidate_account_ids) ? parsed.candidate_account_ids : [],
      last_switched_id: typeof parsed.last_switched_id === 'string' ? parsed.last_switched_id : undefined,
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

export function resolveValidatedPolicyConfig(
  config: AutoSwitchConfigPatch,
  current: AutoSwitchConfig,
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

export async function setAutoSwitchConfigOnDisk(
  ctx: AccountsPolicyContext,
  config: AutoSwitchConfigPatch,
): Promise<AutoSwitchConfig> {
  validateAccountPolicy(config);
  await ctx.init();
  return ctx.withWriteLock(async () => {
    const current = await ctx.getAutoSwitchConfig();
    const updated = resolveValidatedPolicyConfig(config, current);
    await atomicJson(ctx.autoSwitchPath, updated);
    return updated;
  });
}

/**
 * 智能挑选最佳切号候选账号（高阶订阅 ULTRA > PRO > FREE 优先，杜绝把免费账号优先推荐于 PRO 账号之上）
 */
export async function selectBestAccountWithPolicy(
  ctx: AccountsPolicyContext,
  config?: AutoSwitchConfigPatch,
  options?: { currentId?: string; currentEmail?: string; currentQuota?: QuotaData },
): Promise<{
  currentAccount: Account | null;
  bestCandidate: Account | null;
  shouldSwitch: boolean;
  reason: string;
}> {
  if (config !== undefined) validateAccountPolicy(config);
  const savedCfg = await ctx.getAutoSwitchConfig();
  const cfg = config !== undefined ? resolveValidatedPolicyConfig(config, savedCfg) : savedCfg;
  const index = await ctx.loadIndex();
  const currentId = options?.currentId ?? index.current_account_id;
  const storedCurrent = currentId ? await ctx.getAccount(currentId) : null;
  const currentAccount = storedCurrent && options?.currentQuota && options.currentEmail?.toLowerCase() === storedCurrent.email.toLowerCase()
    ? { ...storedCurrent, quota: options.currentQuota }
    : storedCurrent;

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
  const currentRem = ctx.getAccountRemaining(currentAccount, effectiveModel);
  const isLow = currentRem !== null && currentRem <= cfg.reserve_percentage;

  const candidateIds = cfg.candidate_account_ids.length > 0
    ? cfg.candidate_account_ids.filter(id => id !== currentId)
    : index.accounts.map(a => a.id).filter(id => id !== currentId);

  const candidates: Account[] = [];
  for (const cid of candidateIds) {
    const acc = await ctx.getAccount(cid);
    if (acc) candidates.push(acc);
  }

  // Filter valid & evaluate each candidate across fresh / snapshot / cooldown_elapsed tiers
  const nowMs = Date.now();
  const staleAfterSeconds = ctx.getConfiguredQuotaStaleSeconds();
  type ScoredCandidate = { acc: Account; evalResult: StandbyCandidateEvaluation; tierRank: number };
  const allValidScored: ScoredCandidate[] = [];
  for (const acc of candidates) {
    const evalResult = evaluateStandbyCandidate(acc, cfg.monitored_model, {
      staleAfterSeconds,
      nowMs,
      minPercentage: cfg.candidate_min_percentage,
    });
    if (!evalResult) continue;
    allValidScored.push({ acc, evalResult, tierRank: subscriptionTierRank(acc) });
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
  const isDowngradeToFree = subscriptionTierRank(currentAccount) >= 2 && subscriptionTierRank(best) < 2;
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
