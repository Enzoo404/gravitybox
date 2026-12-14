import { getActiveLocale } from '../i18n.js';
import type { ApiPricing } from './types.js';

const PLATFORM_EN_MAP: Record<string, string> = {
  'Google Cloud 标准 Global API': 'Google Cloud Standard Global API',
  'Anthropic 标准 API': 'Anthropic Standard API',
  'OpenAI 标准 API': 'OpenAI Standard API',
  '开放权重模型 API 参考基准': 'Open-Weight Model API Reference Benchmark',
};

function translateProvenanceConditionsToEn(text: string): string {
  if (!/[\u4e00-\u9fff]/.test(text)) return text;
  return text
    .replace(/Google Cloud 官方推广期标准 Global API 文本基准/g, 'Google Cloud official promotional Global API text benchmark')
    .replace(/Google Cloud 官方 ([A-Za-z0-9 ._-]+) 标准 Global API 文本基准/g, 'Google Cloud official $1 standard Global API text benchmark')
    .replace(/Google Cloud 官方 ([A-Za-z0-9 ._-]+) 高阶推理模型标准基准/g, 'Google Cloud official $1 reasoning model standard benchmark')
    .replace(/Google Cloud 官方 ([A-Za-z0-9 ._-]+) 标准文本基准/g, 'Google Cloud official $1 standard text benchmark')
    .replace(/Google Cloud 官方 ([A-Za-z0-9 ._-]+) 标准定价/g, 'Google Cloud official $1 standard pricing')
    .replace(/Anthropic 官方 ([A-Za-z0-9 ._-]+) 标准文本基准/g, 'Anthropic official $1 standard text benchmark')
    .replace(/Anthropic 官方 ([A-Za-z0-9 ._-]+) 标准 API 最新降价/g, 'Anthropic official $1 standard API updated pricing')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 官方推广期文本基准做等效估算/g, 'Estimated from $1 official promotional text benchmark')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 官方正式定价做等效估算/g, 'Estimated from $1 official standard pricing')
    .replace(/前期参考 ([A-Za-z0-9 ._-]+) 系列标准 API 文本基准估算/g, 'Previously estimated from $1 series standard API text benchmark')
    .replace(/前期参考 ([A-Za-z0-9 ._-]+) 标准 API 文本基准估算/g, 'Previously estimated from $1 standard API text benchmark')
    .replace(/参考同类开放权重 120B 模型公开 API 基准估算/g, 'Estimated from comparable open-weight 120B model public API benchmarks')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 系列公开文本基准估算/g, 'Estimated from $1 series public text benchmark')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 系列文本基准估算/g, 'Estimated from $1 series text benchmark')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 标准 Global API 文本基准估算/g, 'Estimated from $1 standard Global API text benchmark')
    .replace(/参考 ([A-Za-z0-9 ._-]+) 标准文本基准估算/g, 'Estimated from $1 standard text benchmark')
    .replace(/基础 ([A-Za-z0-9 ._-]+) 文本参考价；内部 -n 标识按同系列 Flash 基准估算/g, 'Base $1 text reference rate; internal -n variant estimated from Flash series benchmark')
    .replace(/基础 ([A-Za-z0-9 ._-]+) 标准全量定价/g, 'Base $1 standard list pricing')
    .replace(/Google Cloud 标准文本参考价；(\d{4}-\d{2}-\d{2})为本地核价起点，不代表官方调价日期/g, 'Google Cloud standard text reference rate; $1 marks local audit baseline rather than an official price-change date')
    .replace(/Google Cloud 标准文本参考价（([A-Za-z0-9 ._-]+) 历史基准）/g, 'Google Cloud standard text reference rate ($1 historical benchmark)')
    .replace(/沿用历史基准；不代表所有区域、长上下文或缓存写入单价；需按来源逐项核对/g, 'Historical benchmark; excludes regional, long-context, or cache-write surcharges; verify against official source')
    .replace(/沿用历史基准；缓存读取 (\$[0-9.]+\/MTok)，缓存写入 (\$[0-9.]+\/MTok)/g, 'Historical benchmark; cache read $1, cache write $2')
    .replace(/文本基准；缓存读取 (\$[0-9.]+\/MTok)，缓存写入 (\$[0-9.]+\/MTok)；不含工具费用/g, 'Text benchmark; cache read $1, cache write $2; excludes tool charges')
    .replace(/文本基准；输入\/输出采用限时优惠；缓存采用缓存读取基准，优惠截至(\d{4}-\d{2}-\d{2})/g, 'Text benchmark; promotional input/output rate and cache-read rate through $1')
    .replace(/文本基准；输入\/输出采用限时优惠；优惠截至(\d{4}-\d{2}-\d{2})/g, 'Text benchmark; promotional input/output rate through $1')
    .replace(/文本基准；恢复为标准全量定价/g, 'Text benchmark; reverted to standard list pricing')
    .replace(/标准全量定价/g, 'Standard list pricing')
    .replace(/（优惠截至(\d{4}-\d{2}-\d{2})）/g, ' (promotional through $1)')
    .replace(/；优惠截至(\d{4}-\d{2}-\d{2})/g, '; promotional through $1')
    .replace(/（(\d{4}-\d{2}-\d{2})生效）/g, ' (effective $1)')
    .replace(/（<=200k Tokens；缓存写入 (\$[0-9.]+) 自 (\d{4}-\d{2}-\d{2}) 起生效）/g, ' (<=200k tokens; cache write $1 effective $2)')
    .replace(/（<=200k Tokens；含缓存写入 (\$[0-9.]+)）/g, ' (<=200k tokens; includes cache write $1)')
    .replace(/\(<=200k Tokens\)/g, '(<=200k tokens)')
    .replace(/（含 Medium \/ High \/ Thinking 变体）/g, ' (including Medium / High / Thinking variants)')
    .replace(/；/g, '; ');
}

type PricingProvenance = NonNullable<ApiPricing['provenance']>;

const localizedProvenanceEnCache = new WeakMap<
  PricingProvenance,
  {
    platform?: string;
    platformEn?: string;
    conditions?: string;
    conditionsEn?: string;
    result: PricingProvenance;
  }
>();

export function localizePricingProvenance(
  provenance: ApiPricing['provenance'] | null | undefined,
  locale: string = getActiveLocale()
): ApiPricing['provenance'] | null | undefined {
  if (!provenance || locale !== 'en') return provenance;
  const cached = localizedProvenanceEnCache.get(provenance);
  if (
    cached &&
    cached.platform === provenance.platform &&
    cached.platformEn === provenance.platformEn &&
    cached.conditions === provenance.conditions &&
    cached.conditionsEn === provenance.conditionsEn
  ) {
    return cached.result;
  }
  const nextPlatform =
    provenance.platformEn ??
    (provenance.platform ? (PLATFORM_EN_MAP[provenance.platform] ?? provenance.platform) : provenance.platform);
  const nextConditions =
    provenance.conditionsEn ??
    (provenance.conditions ? translateProvenanceConditionsToEn(provenance.conditions) : provenance.conditions);
  const result: PricingProvenance =
    nextPlatform === provenance.platform && nextConditions === provenance.conditions
      ? provenance
      : {
          ...provenance,
          ...(nextPlatform !== undefined ? { platform: nextPlatform } : {}),
          ...(nextConditions !== undefined ? { conditions: nextConditions } : {}),
        };
  localizedProvenanceEnCache.set(provenance, {
    platform: provenance.platform,
    platformEn: provenance.platformEn,
    conditions: provenance.conditions,
    conditionsEn: provenance.conditionsEn,
    result,
  });
  return result;
}

export function localizePricingTable(
  prices: Record<string, ApiPricing>,
  locale: string = getActiveLocale()
): Record<string, ApiPricing> {
  if (locale !== 'en') return prices;
  const out: Record<string, ApiPricing> = {};
  for (const [key, entry] of Object.entries(prices)) {
    out[key] = {
      ...entry,
      ...(entry.provenance ? { provenance: localizePricingProvenance(entry.provenance, locale) ?? undefined } : {}),
      ...(Array.isArray(entry.intervals)
        ? {
            intervals: entry.intervals.map((iv) => ({
              ...iv,
              ...(iv.provenance ? { provenance: localizePricingProvenance(iv.provenance, locale) ?? undefined } : {}),
            })),
          }
        : {}),
    };
  }
  return out;
}
