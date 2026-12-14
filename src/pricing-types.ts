/**
 * 定价核心纯数据结构定义（零业务依赖叶模块）。
 * 供 model-catalog、usage-types 与 pricing 等模块单向复用，切断循环依赖。
 */

export interface ApiPricingContextTier {
  /** 单步总输入规模阈值（promptTokens > thresholdTokens 触发；inclusive=true 时为 >=） */
  thresholdTokens: number;
  inclusive?: boolean;
  input: number;  // 每 1M Tokens 美元
  output: number; // 每 1M Tokens 美元
  cached: number; // 每 1M Tokens 美元
  cacheWrite?: number;
}

export interface ApiPricing {
  model: string;
  input: number;  // 每 1M Tokens 美元
  output: number; // 每 1M Tokens 美元
  cached: number; // 每 1M Tokens 美元
  cacheWrite?: number;
  /** 可选长上下文阶梯定价（如 >200k Tokens），未配置时沿用平铺单价 */
  contextTiers?: ApiPricingContextTier[];
  provenance?: {
    sourceUrl?: string;
    platform?: string;
    platformEn?: string;
    conditions?: string;
    conditionsEn?: string;
    checkedAt?: string | null;
    validFrom?: string | null;
    validUntil?: string | null;
    verification?: 'confirmed' | 'historical' | 'user';
  };
  intervals?: ApiPricingInterval[];
}

export interface ApiPricingInterval {
  model?: string;
  validFrom?: string | null;
  validUntil?: string | null;
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
  contextTiers?: ApiPricingContextTier[];
  provenance?: {
    sourceUrl?: string;
    platform?: string;
    platformEn?: string;
    conditions?: string;
    conditionsEn?: string;
    checkedAt?: string | null;
    validFrom?: string | null;
    validUntil?: string | null;
    verification?: 'confirmed' | 'historical' | 'user';
  };
}

export type ApiPricingEntry = ApiPricing | ApiPricingInterval[];
