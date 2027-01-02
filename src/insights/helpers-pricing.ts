import { resolveContextTierPricing, type ApiPricing } from '../pricing.js';
import { GENERIC_GEMINI_TIER_TOKENS, MAX_VALID_TTFT_SECONDS } from './constants.js';

const CLAUDE_POOL_OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/;
const ORCHESTRATOR_META_RE = /(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])/;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[-_\s]*[0-9]+(?:\.[0-9]+)?[-_\s]+([a-z0-9][a-z0-9-]*)$/;

const wordTokenRegexCache = new Map<string, RegExp>();
const poolMatchMemoCache = new Map<string, boolean>();

function matchesWordBoundedToken(token: string, haystack: string): boolean {
  let re = wordTokenRegexCache.get(token);
  if (!re) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`);
    if (wordTokenRegexCache.size >= 1024) {
      wordTokenRegexCache.clear();
    }
    wordTokenRegexCache.set(token, re);
  }
  return re.test(haystack);
}

function matchesStandalonePoolToken(poolKey: string, haystack: string, compactHaystack: string): boolean {
  const fk = poolKey.trim().toLowerCase();
  if (!fk) return false;
  if (matchesWordBoundedToken(fk, haystack)) return true;
  const spacedFk = fk.replace(/[-_]+/g, ' ');
  if (spacedFk !== fk && matchesWordBoundedToken(spacedFk, haystack)) return true;
  const match = fk.match(GEMINI_VERSIONED_CODENAME_RE);
  if (match?.[1]) {
    const codename = match[1].trim();
    const codenameTokens = codename.split(/[-\s]+/).filter(Boolean);
    if (
      codename.length >= 3 &&
      codenameTokens.length > 0 &&
      !codenameTokens.every(tok => GENERIC_GEMINI_TIER_TOKENS.has(tok))
    ) {
      if (matchesWordBoundedToken(codename, haystack)) return true;
      const spacedCode = codename.replace(/-/g, ' ');
      if (spacedCode !== codename && matchesWordBoundedToken(spacedCode, haystack)) return true;
    }
  }
  const compactFk = fk.replace(/[^a-z0-9]+/g, '');
  if (compactFk.length >= 3 && compactHaystack === compactFk) return true;
  return false;
}

/**
 * 与前端 QuotaEquivalenceCalculator / usage-cycles.ts 1:1 对齐的模型-配额池匹配器（带正则与结果缓存）。
 */
export function modelMatchesInsightQuotaPool(
  poolKey: string,
  modelName: string,
  hints?: { includedSubfamilies?: readonly string[]; excludedSubfamilies?: readonly string[] },
): boolean {
  const haystack = (modelName ?? '').toLowerCase();
  if (!haystack.trim()) return false;
  const fk = poolKey.trim().toLowerCase();
  const incKey = hints?.includedSubfamilies?.length ? hints.includedSubfamilies.join(',') : '';
  const excKey = hints?.excludedSubfamilies?.length ? hints.excludedSubfamilies.join(',') : '';
  const memoKey = `${fk}|${incKey}|${excKey}|${haystack}`;
  const cached = poolMatchMemoCache.get(memoKey);
  if (cached !== undefined) return cached;

  let matched: boolean;
  if (ORCHESTRATOR_META_RE.test(haystack)) {
    matched = false;
  } else if (!fk || fk === 'all') {
    matched = true;
  } else {
    const compactHaystack = haystack.replace(/[^a-z0-9]+/g, '');
    let decided: boolean | undefined;
    for (const sub of hints?.excludedSubfamilies ?? []) {
      if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) {
        decided = false;
        break;
      }
    }
    if (decided === undefined) {
      for (const sub of hints?.includedSubfamilies ?? []) {
        if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) {
          decided = true;
          break;
        }
      }
    }
    if (decided !== undefined) {
      matched = decided;
    } else if (fk === 'gemini') {
      matched =
        haystack.includes('gemini') &&
        !haystack.includes('argon') &&
        !haystack.includes('carbon') &&
        !haystack.includes('claude') &&
        !haystack.includes('gpt') &&
        !haystack.includes('openai');
    } else if (fk === 'claude') {
      matched =
        haystack.includes('claude') ||
        haystack.includes('sonnet') ||
        haystack.includes('opus') ||
        haystack.includes('haiku') ||
        haystack.includes('gpt') ||
        haystack.includes('openai') ||
        CLAUDE_POOL_OPENAI_O_SERIES_RE.test(haystack);
    } else {
      matched = matchesStandalonePoolToken(fk, haystack, compactHaystack);
    }
  }

  if (poolMatchMemoCache.size >= 4096) {
    poolMatchMemoCache.clear();
  }
  poolMatchMemoCache.set(memoKey, matched);
  return matched;
}

export interface EventCacheAndCostMetrics {
  cache_read_saved_usd: number;
  cache_read_premium_usd: number;
  cache_write_saved_usd: number;
  cache_write_premium_usd: number;
  cache_saved_usd: number;
  signed_cache_saved_usd?: number;
  input_usd: number;
  output_usd: number;
  cache_read_usd: number;
  cache_write_usd: number;
}

interface UnitPriceLike {
  input?: unknown;
  output?: unknown;
  cached?: unknown;
  cacheWrite?: unknown;
  contextTiers?: unknown;
}

function resolveEffectivePriceForEvent(
  unitPrice: UnitPriceLike | null | undefined,
  promptTokens?: number,
): { inputRate: number; outputRate: number; cachedRate: number; writeRate: number } | null {
  if (!unitPrice || typeof unitPrice !== 'object') return null;
  let effective: UnitPriceLike = unitPrice;
  if (Array.isArray(unitPrice.contextTiers) && unitPrice.contextTiers.length > 0 && typeof promptTokens === 'number' && promptTokens > 0) {
    effective = resolveContextTierPricing(unitPrice as ApiPricing, promptTokens);
  }
  const inputRate = typeof effective.input === 'number' && Number.isFinite(effective.input) ? effective.input : NaN;
  const outputRate = typeof effective.output === 'number' && Number.isFinite(effective.output) ? effective.output : 0;
  const cachedRate = typeof effective.cached === 'number' && Number.isFinite(effective.cached) ? effective.cached : NaN;
  const writeRate = typeof effective.cacheWrite === 'number' && Number.isFinite(effective.cacheWrite) ? effective.cacheWrite : inputRate;
  return { inputRate, outputRate, cachedRate, writeRate };
}

/**
 * 将单条事件的四项美元成本解剖与缓存读取毛省/写入溢价写入复用的输出对象（零逐行堆分配，自动适配 >200K 长上下文阶梯价）。
 */
export function computeEventCacheMetricsInto(
  out: EventCacheAndCostMetrics,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: UnitPriceLike | null | undefined,
  lockedUsd?: number | null,
): EventCacheAndCostMetrics {
  const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
  const rates = resolveEffectivePriceForEvent(unitPrice, promptTokens);
  if (!rates || !Number.isFinite(rates.inputRate)) {
    out.cache_read_saved_usd = 0;
    out.cache_read_premium_usd = 0;
    out.cache_write_saved_usd = 0;
    out.cache_write_premium_usd = 0;
    out.cache_saved_usd = 0;
    out.signed_cache_saved_usd = undefined;
    out.input_usd = 0;
    out.output_usd = 0;
    out.cache_read_usd = 0;
    out.cache_write_usd = 0;
    return out;
  }
  const { inputRate, outputRate, cachedRate, writeRate } = rates;
  // D10 + B04-07: Separate signed cache read vs write differentials so read overhead never masquerades as write premium
  const signedReadSaved =
    Number.isFinite(cachedRate) && cachedTokens > 0
      ? (cachedTokens * (inputRate - cachedRate)) / 1_000_000
      : 0;
  const signedWriteSaved =
    cacheWriteTokens > 0 && Number.isFinite(writeRate)
      ? (cacheWriteTokens * (inputRate - writeRate)) / 1_000_000
      : 0;
  const rawInputUsd = (Math.max(0, inputTokens) * Math.max(0, inputRate)) / 1_000_000;
  const rawOutputUsd = (Math.max(0, outputTokens) * Math.max(0, outputRate)) / 1_000_000;
  const rawCacheReadUsd = Number.isFinite(cachedRate)
    ? (Math.max(0, cachedTokens) * Math.max(0, cachedRate)) / 1_000_000
    : 0;
  const rawCacheWriteUsd = Number.isFinite(writeRate)
    ? (Math.max(0, cacheWriteTokens) * Math.max(0, writeRate)) / 1_000_000
    : 0;
  const rawSum = rawInputUsd + rawOutputUsd + rawCacheReadUsd + rawCacheWriteUsd;
  const scale =
    typeof lockedUsd === 'number' && Number.isFinite(lockedUsd) && lockedUsd >= 0 && rawSum > 1e-12
      ? lockedUsd / rawSum
      : 1;
  const scaledReadSaved = Math.max(0, signedReadSaved) * scale;
  const scaledReadPremium = Math.max(0, -signedReadSaved) * scale;
  const scaledWriteSaved = Math.max(0, signedWriteSaved) * scale;
  const scaledWritePremium = Math.max(0, -signedWriteSaved) * scale;
  const signedNetSaved = (signedReadSaved + signedWriteSaved) * scale;
  out.cache_read_saved_usd = scaledReadSaved;
  out.cache_read_premium_usd = scaledReadPremium;
  out.cache_write_saved_usd = scaledWriteSaved;
  out.cache_write_premium_usd = scaledWritePremium;
  out.cache_saved_usd = Math.max(0, signedNetSaved);
  out.signed_cache_saved_usd = signedNetSaved;
  out.input_usd = rawInputUsd * scale;
  out.output_usd = rawOutputUsd * scale;
  out.cache_read_usd = rawCacheReadUsd * scale;
  out.cache_write_usd = rawCacheWriteUsd * scale;
  return out;
}

/**
 * 计算单条事件的四项美元成本解剖与缓存读取毛省/写入溢价（自动适配 >200K 长上下文阶梯价）。
 */
export function computeEventCacheMetrics(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: UnitPriceLike | null | undefined,
  lockedUsd?: number | null,
): EventCacheAndCostMetrics {
  const out: EventCacheAndCostMetrics = {
    cache_read_saved_usd: 0,
    cache_read_premium_usd: 0,
    cache_write_saved_usd: 0,
    cache_write_premium_usd: 0,
    cache_saved_usd: 0,
    input_usd: 0,
    output_usd: 0,
    cache_read_usd: 0,
    cache_write_usd: 0,
  };
  return computeEventCacheMetricsInto(
    out,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    unitPrice,
    lockedUsd,
  );
}

/**
 * 从锁定单价计算单条事件的保守缓存节省美元金额（扣除缓存写入溢价，下限为 0；支持长上下文阶梯价）。
 */
export function computeEventCacheSavedUsd(
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: { input?: unknown; cached?: unknown; cacheWrite?: unknown; contextTiers?: unknown } | null | undefined,
  promptTokens?: number,
): number {
  const effPrompt = promptTokens ?? Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
  const rates = resolveEffectivePriceForEvent(unitPrice, effPrompt);
  if (!rates || !Number.isFinite(rates.inputRate) || !Number.isFinite(rates.cachedRate) || cachedTokens <= 0) return 0;
  if (rates.inputRate <= rates.cachedRate) return 0;
  const grossSaved = (cachedTokens * (rates.inputRate - rates.cachedRate)) / 1_000_000;
  const writePremium =
    cacheWriteTokens > 0 && Number.isFinite(rates.writeRate) && rates.writeRate > rates.inputRate
      ? (cacheWriteTokens * (rates.writeRate - rates.inputRate)) / 1_000_000
      : 0;
  return Math.max(0, grossSaved - writePremium);
}

/**
 * 固定内存对数分段 TTFT 直方图：小样本 (<512) 保持精确数组，大样本自动无缝转入 238 桶 Uint32Array，零时间截断偏差。
 */
export class LogTtftHistogram {
  private static readonly EXACT_THRESHOLD = 512;
  // Segments: [0..2s @ 0.05s = 40], [2..10s @ 0.2s = 40], [10..60s @ 1s = 50], [60..600s @ 5s = 108] -> 238 buckets
  private static readonly BUCKET_COUNT = 238;

  private exact: number[] | null = [];
  private buckets: Uint32Array | null = null;
  private bucketMin: Float64Array | null = null;
  private bucketMax: Float64Array | null = null;
  private _count = 0;
  private _sum = 0;

  public static bucketIndexFor(sec: number): number {
    const clamped = Math.max(0, Math.min(MAX_VALID_TTFT_SECONDS, sec));
    if (clamped < 2) return Math.min(39, Math.floor(clamped / 0.05));
    if (clamped < 10) return 40 + Math.min(39, Math.floor((clamped - 2) / 0.2));
    if (clamped < 60) return 80 + Math.min(49, Math.floor((clamped - 10) / 1));
    return 130 + Math.min(107, Math.floor((clamped - 60) / 5));
  }

  private static bucketBounds(idx: number): [number, number] {
    if (idx < 40) return [idx * 0.05, (idx + 1) * 0.05];
    if (idx < 80) {
      const k = idx - 40;
      return [2 + k * 0.2, 2 + (k + 1) * 0.2];
    }
    if (idx < 130) {
      const k = idx - 80;
      return [10 + k, 10 + k + 1];
    }
    const k = idx - 130;
    return [60 + k * 5, Math.min(MAX_VALID_TTFT_SECONDS, 60 + (k + 1) * 5)];
  }

  public get count(): number {
    return this._count;
  }

  public get sum(): number {
    return this._sum;
  }

  public add(sec: number): void {
    if (!Number.isFinite(sec) || sec <= 0 || sec > MAX_VALID_TTFT_SECONDS) return;
    this.addPrecomputed(sec, this.exact !== null && this.exact.length < LogTtftHistogram.EXACT_THRESHOLD ? -1 : LogTtftHistogram.bucketIndexFor(sec));
  }

  /** Fast path when the caller has already validated `sec` and computed `LogTtftHistogram.bucketIndexFor(sec)` once across multiple histograms. */
  public addPrecomputed(sec: number, precomputedBucketIndex: number): void {
    this._count += 1;
    this._sum += sec;
    if (this.exact !== null) {
      if (this.exact.length < LogTtftHistogram.EXACT_THRESHOLD) {
        this.exact.push(sec);
        return;
      }
      const arr = new Uint32Array(LogTtftHistogram.BUCKET_COUNT);
      const mins = new Float64Array(LogTtftHistogram.BUCKET_COUNT);
      const maxs = new Float64Array(LogTtftHistogram.BUCKET_COUNT);
      mins.fill(Number.POSITIVE_INFINITY);
      maxs.fill(Number.NEGATIVE_INFINITY);
      for (const v of this.exact) {
        const bi = LogTtftHistogram.bucketIndexFor(v);
        arr[bi]! += 1;
        if (v < mins[bi]!) mins[bi] = v;
        if (v > maxs[bi]!) maxs[bi] = v;
      }
      this.exact = null;
      this.buckets = arr;
      this.bucketMin = mins;
      this.bucketMax = maxs;
    }
    const bi = precomputedBucketIndex >= 0 ? precomputedBucketIndex : LogTtftHistogram.bucketIndexFor(sec);
    this.buckets![bi]! += 1;
    if (sec < this.bucketMin![bi]!) this.bucketMin![bi] = sec;
    if (sec > this.bucketMax![bi]!) this.bucketMax![bi] = sec;
  }

  public quantile(q: number): number | null {
    if (this._count === 0 || !Number.isFinite(q)) return null;
    const clampedQ = Math.max(0, Math.min(1, q));
    if (this.exact !== null) {
      const sorted = [...this.exact].sort((a, b) => a - b);
      if (sorted.length === 1) return sorted[0]!;
      const pos = clampedQ * (sorted.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      if (lo === hi) return sorted[lo]!;
      return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
    }
    // D15: Align histogram quantile rank definition with exact R-7 linear interpolation (pos = q * (N - 1))
    // and interpolate across inter-bucket gaps using observed adjacent bucket endpoints.
    const pos1 = 1 + clampedQ * (this._count - 1);
    let cum = 0;
    let prevMax: number | null = null;
    for (let i = 0; i < LogTtftHistogram.BUCKET_COUNT; i++) {
      const c = this.buckets![i]!;
      if (c === 0) continue;
      const bMin = this.bucketMin![i]!;
      const bMax = this.bucketMax![i]!;
      const [fallbackLo, fallbackHi] = LogTtftHistogram.bucketBounds(i);
      const lo = Number.isFinite(bMin) ? bMin : fallbackLo;
      const hi = Number.isFinite(bMax) ? bMax : fallbackHi;
      if (cum + c >= pos1) {
        if (pos1 < cum + 1 && prevMax !== null) {
          return prevMax + (lo - prevMax) * (pos1 - cum);
        }
        if (c <= 1 || lo >= hi) return lo;
        const frac = Math.max(0, Math.min(1, (pos1 - (cum + 1)) / (c - 1)));
        return lo + (hi - lo) * frac;
      }
      cum += c;
      prevMax = hi;
    }
    return prevMax ?? MAX_VALID_TTFT_SECONDS;
  }
}
