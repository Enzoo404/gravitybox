import {
  INTERNAL_DERIVATIVE_RE,
  NON_STANDARD_QUOTE_CHANNEL_RE,
  nextDayStartIso,
  normalizeIsoDateOnly,
  normalizeUpstreamModelKey,
  ratesClose,
} from './constants.mjs';

export const MONTH_PATTERNS = [
  '(?:january|jan)',
  '(?:february|feb)',
  '(?:march|mar)',
  '(?:april|apr)',
  '(?:may)',
  '(?:june|jun)',
  '(?:july|jul)',
  '(?:august|aug)',
  '(?:september|sept|sep)',
  '(?:october|oct)',
  '(?:november|nov)',
  '(?:december|dec)',
];

export function extractMatchedNormalizedQuote(cleanText, rawQuote) {
  if (!cleanText || typeof cleanText !== 'string') return null;
  const normQuote = String(rawQuote ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (normQuote.length < 6) return null;
  const normText = cleanText.replace(/\s+/g, ' ').toLowerCase();
  const stripPipes = (s) =>
    s
      .replace(/\s*\|\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const quoteMatched = normText.includes(normQuote) || stripPipes(normText).includes(stripPipes(normQuote));
  return quoteMatched ? normQuote : null;
}

export function extractUsdPricesFromQuote(normQuote) {
  return [...normQuote.matchAll(/(?:\$|usd\s*)(\d+(?:,\d{3})*(?:\.\d+)?)/gi)]
    .map((m) => Number.parseFloat(m[1].replace(/,/g, '')))
    .filter((n) => Number.isFinite(n));
}

export function quoteMatchesRates(priceNums, { input, output, cached, cacheWrite }) {
  if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(output) || output <= 0) {
    return false;
  }
  const hasInput = priceNums.some((n) => ratesClose(n, input));
  const hasOutput = priceNums.some((n) => ratesClose(n, output));
  if (!hasInput || !hasOutput) return false;
  if (ratesClose(input, output)) {
    const sameCount = priceNums.filter((n) => ratesClose(n, input)).length;
    if (sameCount < 2) return false;
  }
  if (Number.isFinite(cached) && cached > 0) {
    if (!priceNums.some((n) => ratesClose(n, cached))) return false;
  }
  if (Number.isFinite(cacheWrite) && cacheWrite > 0) {
    if (!priceNums.some((n) => ratesClose(n, cacheWrite))) return false;
  }
  return true;
}

export function quoteContainsThreshold(normQuote, thresholdTokens) {
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) return false;
  const forms = new Set([String(thresholdTokens), thresholdTokens.toLocaleString('en-US')]);
  if (thresholdTokens % 1000 === 0) {
    const k = thresholdTokens / 1000;
    forms.add(`${k}k`);
    forms.add(`${k} k`);
  }
  if (thresholdTokens >= 1_000_000 && thresholdTokens % 100_000 === 0) {
    const m = thresholdTokens / 1_000_000;
    forms.add(`${m}m`);
    forms.add(`${m} m`);
  }
  for (const form of forms) {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^0-9a-z.])${escaped}(?:$|[^0-9a-z])`, 'i').test(normQuote)) {
      return true;
    }
  }
  return false;
}

export function quoteContainsDate(normQuote, isoDate) {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const mNum = Number.parseInt(mStr, 10);
  const dNum = Number.parseInt(dStr, 10);
  const monthPat = MONTH_PATTERNS[mNum - 1];
  const dayPat = `0?${dNum}`;
  const monthNumPat = `0?${mNum}`;
  const patterns = [
    new RegExp(`(?:^|[^0-9])${yStr}[-/]${monthNumPat}[-/]${dayPat}(?:$|[^0-9])`),
    new RegExp(`(?:^|[^a-z0-9])${monthPat}\\.?\\s+${dayPat}(?:st|nd|rd|th)?(?:,\\s*|\\s+)${yStr}(?:$|[^0-9])`, 'i'),
    new RegExp(`(?:^|[^0-9])${dayPat}(?:st|nd|rd|th)?\\s+${monthPat}\\.?(?:,\\s*|\\s+)${yStr}(?:$|[^0-9])`, 'i'),
    new RegExp(`${yStr}\\s*年\\s*${monthNumPat}\\s*月\\s*${dayPat}\\s*日`),
  ];
  return patterns.some((re) => re.test(normQuote));
}

export function quoteHasNonStandardChannel(normQuote, modelNorm = '') {
  if (!NON_STANDARD_QUOTE_CHANNEL_RE.test(normQuote)) return false;
  if (modelNorm && NON_STANDARD_QUOTE_CHANNEL_RE.test(modelNorm)) return false;
  return true;
}

export function verifyOfficialEvidence(cleanText, item) {
  if (!item || typeof item !== 'object') return false;
  const normQuote = extractMatchedNormalizedQuote(cleanText, item.evidenceQuote);
  if (!normQuote) return false;

  const modelNorm = normalizeUpstreamModelKey(item.officialModelName || item.catalogKey || '');
  if (quoteHasNonStandardChannel(normQuote, modelNorm)) return false;
  const modelTokens = modelNorm.split(/[^a-z0-9]+/).filter(Boolean);
  if (modelTokens.length === 0) return false;
  const normQuoteTokens = normQuote.replace(/[^a-z0-9]+/g, ' ');
  for (const tok of modelTokens) {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`).test(normQuoteTokens)) return false;
  }

  const priceNums = extractUsdPricesFromQuote(normQuote);
  return quoteMatchesRates(priceNums, {
    input: item.inputPer1M,
    output: item.outputPer1M,
    cached: item.cachedPer1M,
    cacheWrite: item.cacheWritePer1M,
  });
}

export function verifyOfficialTierEvidence(cleanText, item) {
  if (!item || typeof item !== 'object') return false;
  if (item.hasContextTiers !== true || item.hasMultipleContextTiers === true) return false;
  if (
    !Number.isSafeInteger(item.contextThresholdTokens) ||
    item.contextThresholdTokens < 10_000 ||
    item.contextThresholdTokens > 10_000_000
  ) {
    return false;
  }
  const rawQuote =
    typeof item.tierEvidenceQuote === 'string' && item.tierEvidenceQuote.trim()
      ? item.tierEvidenceQuote
      : item.evidenceQuote;
  const normQuote = extractMatchedNormalizedQuote(cleanText, rawQuote);
  if (!normQuote) return false;
  const modelNorm = normalizeUpstreamModelKey(item.officialModelName || item.catalogKey || '');
  if (quoteHasNonStandardChannel(normQuote, modelNorm)) return false;
  if (!quoteContainsThreshold(normQuote, item.contextThresholdTokens)) return false;

  const priceNums = extractUsdPricesFromQuote(normQuote);
  return quoteMatchesRates(priceNums, {
    input: item.tierInputPer1M,
    output: item.tierOutputPer1M,
    cached: item.tierCachedPer1M,
    cacheWrite: item.tierCacheWritePer1M,
  });
}

export function verifyOfficialPromoEvidence(cleanText, item) {
  if (!item || typeof item !== 'object') return false;
  const promoDate = normalizeIsoDateOnly(item.promoValidUntil);
  if (!promoDate) return false;
  const rawQuote =
    typeof item.promoEvidenceQuote === 'string' && item.promoEvidenceQuote.trim()
      ? item.promoEvidenceQuote
      : item.evidenceQuote;
  const normQuote = extractMatchedNormalizedQuote(cleanText, rawQuote);
  if (!normQuote) return false;
  const nextDayDate = nextDayStartIso(promoDate)?.slice(0, 10) ?? '';
  if (!quoteContainsDate(normQuote, promoDate) && !(nextDayDate && quoteContainsDate(normQuote, nextDayDate))) {
    return false;
  }

  const priceNums = extractUsdPricesFromQuote(normQuote);
  return quoteMatchesRates(priceNums, {
    input: item.postPromoInputPer1M,
    output: item.postPromoOutputPer1M,
    cached: item.postPromoCachedPer1M,
    cacheWrite: item.postPromoCacheWritePer1M,
  });
}

export function isTrackedCanonicalModel(key, catalog) {
  if (!key || INTERNAL_DERIVATIVE_RE.test(key)) return false;
  const activeSet = new Set(catalog.activeModels ?? []);
  if (activeSet.has(key)) return true;
  const entry = catalog.prices?.[key];
  if (!entry || Array.isArray(entry)) return false;
  return entry.provenance?.verification === 'confirmed';
}

export function findActiveIntervalWithGapTolerance(intervals, nowMs) {
  if (!Array.isArray(intervals) || intervals.length === 0) return null;
  const direct = intervals.find((iv) => {
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : -Infinity;
    const u = iv?.validUntil ? Date.parse(iv.validUntil) : Infinity;
    return nowMs >= f && nowMs < u;
  });
  if (direct) return direct;
  // 1 秒缝隙容错保护（与 src/pricing/temporal-pricing.ts 对齐：仅当存在间隔 <= 1000ms 的真实后继区间时桥接，孤立过期区间严格返回 null）
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i];
    if (!iv?.validUntil) continue;
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : -Infinity;
    const u = Date.parse(iv.validUntil);
    if (!Number.isFinite(u) || nowMs < f || nowMs < u || nowMs > u + 1000) continue;
    for (let j = 0; j < intervals.length; j += 1) {
      if (j === i) continue;
      const next = intervals[j];
      if (!next?.validFrom) continue;
      const nextFromMs = Date.parse(next.validFrom);
      if (Number.isFinite(nextFromMs) && nextFromMs > u && nextFromMs - u <= 1000 && nowMs < nextFromMs) {
        return iv;
      }
    }
  }
  return null;
}

export function resolveCurrentRate(entry, nowMs = Date.now()) {
  if (!entry) return null;
  if (Array.isArray(entry)) {
    return findActiveIntervalWithGapTolerance(entry, nowMs) ?? entry[entry.length - 1];
  }
  if (Array.isArray(entry.intervals) && entry.intervals.length > 0) {
    const matched = findActiveIntervalWithGapTolerance(entry.intervals, nowMs);
    if (matched) return matched;
  }
  return entry;
}

export const TRANSITION_GRACE_WINDOW_MS = 72 * 3600 * 1000;

export function getRecentlyExpiredPrevInterval(entry, nowMs = Date.now()) {
  const intervals = Array.isArray(entry) ? entry : entry?.intervals;
  if (!Array.isArray(intervals) || intervals.length < 2) return null;
  const active = findActiveIntervalWithGapTolerance(intervals, nowMs);
  if (!active?.validFrom) return null;
  const activeFromMs = Date.parse(active.validFrom);
  if (!Number.isFinite(activeFromMs)) return null;
  const elapsed = nowMs - activeFromMs;
  if (elapsed < 0 || elapsed > TRANSITION_GRACE_WINDOW_MS) return null;
  const prev = intervals.find((iv) => {
    if (!iv || iv === active || !iv.validUntil) return false;
    const u = Date.parse(iv.validUntil);
    return Number.isFinite(u) && activeFromMs >= u - 1000 && activeFromMs <= u + 2000;
  });
  return prev ? { active, prev } : null;
}

export function isRecentTransitionRollback({ entry, officialValid, official, litellm, nowMs = Date.now() }) {
  const transition = getRecentlyExpiredPrevInterval(entry, nowMs);
  if (!transition) return null;
  const { prev } = transition;
  const officialHitsPrev =
    officialValid &&
    tupleMatchesRate(prev, official.inputPer1M, official.outputPer1M, official.cachedPer1M, official.cacheWritePer1M);
  const litellmHitsPrev =
    Boolean(litellm) && tupleMatchesRate(prev, litellm.input, litellm.output, litellm.cached, litellm.cacheWrite);
  if (officialHitsPrev || litellmHitsPrev) {
    return transition;
  }
  return null;
}

/**
 * 官网页面常在促销期结束后仍保留旧促销价与截止日脚注（如 “through November 30, 2026”）。
 * 若截止日已过、本地已有以该日结束的历史区间，且官网报价恰好等于该历史区间价格，
 * 说明官网展示的是已过期的促销价而非当前价：本地区间表早已排期并切换，不应再触发价格漂移黄灯。
 * 过渡宽限期内（72h）仍保持由 isRecentTransitionRollback 人工复核的既有保守行为。
 */
export function isStaleExpiredPromoQuote({ entry, official, nowMs = Date.now() }) {
  const promoDate = normalizeIsoDateOnly(official?.promoValidUntil);
  if (!promoDate) return false;
  const promoEndMs = Date.parse(`${promoDate}T23:59:59Z`);
  if (!Number.isFinite(promoEndMs) || promoEndMs + 1000 > nowMs) return false;
  if (getRecentlyExpiredPrevInterval(entry, nowMs)) return false;
  const intervals = Array.isArray(entry) ? entry : entry?.intervals;
  if (!Array.isArray(intervals) || intervals.length < 2) return false;
  const active = findActiveIntervalWithGapTolerance(intervals, nowMs);
  if (!active) return false;
  const expired = intervals.find(
    (iv) => iv && iv !== active && typeof iv.validUntil === 'string' && iv.validUntil.startsWith(promoDate),
  );
  if (!expired) return false;
  return (
    tupleMatchesRate(
      expired,
      official.inputPer1M,
      official.outputPer1M,
      official.cachedPer1M,
      official.cacheWritePer1M,
    ) && tierMatchesRate(expired, true, official, null)
  );
}

export function hasPendingFutureInterval(entry, nowMs = Date.now()) {
  const intervals = Array.isArray(entry) ? entry : entry?.intervals;
  if (!Array.isArray(intervals)) return false;
  return intervals.some((iv) => {
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : NaN;
    return Number.isFinite(f) && f > nowMs;
  });
}

export function getPendingFutureIntervals(entry, nowMs = Date.now()) {
  const intervals = Array.isArray(entry) ? entry : entry?.intervals;
  if (!Array.isArray(intervals)) return [];
  return intervals.filter((iv) => {
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : NaN;
    return Number.isFinite(f) && f > nowMs;
  });
}

export function tupleMatchesRate(rate, inputVal, outputVal, cachedVal, cacheWriteVal) {
  if (!rate) return false;
  if (!ratesClose(rate.input, inputVal) || !ratesClose(rate.output, outputVal)) return false;
  if (Number.isFinite(cachedVal) && !ratesClose(rate.cached, cachedVal)) return false;
  if (rate.cacheWrite !== undefined && Number.isFinite(cacheWriteVal) && !ratesClose(rate.cacheWrite, cacheWriteVal)) {
    return false;
  }
  return true;
}

export function tierMatchesRate(rate, officialValid, official, litellm) {
  const primaryTier = Array.isArray(rate?.contextTiers) && rate.contextTiers.length > 0 ? rate.contextTiers[0] : null;
  if (officialValid) {
    if (official.hasMultipleContextTiers === true) return false;
    if (Boolean(official.hasContextTiers) !== Boolean(primaryTier)) return false;
    const hasOfficialTierNums =
      Number.isFinite(official.tierInputPer1M) &&
      official.tierInputPer1M > 0 &&
      Number.isFinite(official.tierOutputPer1M) &&
      official.tierOutputPer1M > 0;
    if (primaryTier && hasOfficialTierNums) {
      if (
        Number.isSafeInteger(official.contextThresholdTokens) &&
        official.contextThresholdTokens > 0 &&
        official.contextThresholdTokens !== primaryTier.thresholdTokens
      ) {
        return false;
      }
      if (
        !ratesClose(primaryTier.input, official.tierInputPer1M) ||
        !ratesClose(primaryTier.output, official.tierOutputPer1M)
      ) {
        return false;
      }
      if (Number.isFinite(official.tierCachedPer1M) && !ratesClose(primaryTier.cached, official.tierCachedPer1M)) {
        return false;
      }
      if (
        primaryTier.cacheWrite !== undefined &&
        Number.isFinite(official.tierCacheWritePer1M) &&
        !ratesClose(primaryTier.cacheWrite, official.tierCacheWritePer1M)
      ) {
        return false;
      }
    }
  }
  if (litellm?.contextTier && primaryTier && primaryTier.thresholdTokens === litellm.contextTier.thresholdTokens) {
    if (
      !ratesClose(primaryTier.input, litellm.contextTier.input) ||
      !ratesClose(primaryTier.output, litellm.contextTier.output)
    ) {
      return false;
    }
    if (Number.isFinite(litellm.contextTier.cached) && !ratesClose(primaryTier.cached, litellm.contextTier.cached)) {
      return false;
    }
    if (
      primaryTier.cacheWrite !== undefined &&
      Number.isFinite(litellm.contextTier.cacheWrite) &&
      !ratesClose(primaryTier.cacheWrite, litellm.contextTier.cacheWrite)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 若本地已预设未来区间且上游出现的差异正好吻合该预设未来区间（同时未出现未预期的其它价格、阶梯或截止日偏离），
 * 说明属于已知且已排期生效的过渡期定价，无需每日重复报黄灯。
 */
export function isAccountedByFutureInterval({ local, entry, officialValid, official, litellm, nowMs = Date.now() }) {
  const futureIntervals = getPendingFutureIntervals(entry, nowMs);
  if (futureIntervals.length === 0) return false;

  if (officialValid && official.promoValidUntil) {
    const existingUntil = local.validUntil ?? local.provenance?.validUntil ?? '';
    if (!existingUntil || !existingUntil.startsWith(official.promoValidUntil.slice(0, 10))) {
      return false;
    }
  }

  return futureIntervals.some((iv) => {
    const officialMatchesLocalOrFuture =
      !officialValid ||
      (tupleMatchesRate(
        local,
        official.inputPer1M,
        official.outputPer1M,
        official.cachedPer1M,
        official.cacheWritePer1M,
      ) &&
        tierMatchesRate(local, true, official, null)) ||
      (tupleMatchesRate(
        iv,
        official.inputPer1M,
        official.outputPer1M,
        official.cachedPer1M,
        official.cacheWritePer1M,
      ) &&
        tierMatchesRate(iv, true, official, null));

    const litellmMatchesLocalOrFuture =
      !litellm ||
      (tupleMatchesRate(local, litellm.input, litellm.output, litellm.cached, litellm.cacheWrite) &&
        tierMatchesRate(local, false, null, litellm)) ||
      (tupleMatchesRate(iv, litellm.input, litellm.output, litellm.cached, litellm.cacheWrite) &&
        tierMatchesRate(iv, false, null, litellm));

    return officialMatchesLocalOrFuture && litellmMatchesLocalOrFuture;
  });
}
