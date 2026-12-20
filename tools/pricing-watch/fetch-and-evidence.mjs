import {
  INTERNAL_DERIVATIVE_RE,
  MAX_PAGE_CHARS,
  NON_STANDARD_QUOTE_CHANNEL_RE,
  VALID_HOST_MODEL_KEY_RE,
  canonicalCatalogKeyForNewModel,
  expandCanonicalVariants,
  nextDayStartIso,
  normalizeIsoDateOnly,
  normalizeUpstreamModelKey,
  ratesClose,
} from './constants.mjs';

const HTML_NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  '#36': '$',
};

export function decodeHtmlEntities(text) {
  return text.replace(/&(?:(nbsp|amp|lt|gt|quot|apos|#39|#36)|#(\d+));/gi, (_, named, dec) => {
    if (named) return HTML_NAMED_ENTITIES[named.toLowerCase()] ?? ' ';
    const code = Number.parseInt(dec, 10);
    return Number.isFinite(code) && code >= 32 && code < 127 ? String.fromCharCode(code) : ' ';
  });
}

/**
 * 将官方 HTML 定价页转换为保留表格边界的结构化纯文本，并在超长时优先保留含价格锚点的窗口。
 */
export function extractCleanPricingText(html, maxChars = MAX_PAGE_CHARS) {
  if (!html || typeof html !== 'string') return '';
  let stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<\/(?:tr|li|p|div|section|article|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  stripped = decodeHtmlEntities(stripped);
  const lines = stripped
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/\s*\|\s*/g, ' | ')
        .trim(),
    )
    .filter((line) => line.length > 0);

  const fullText = lines.join('\n');
  if (fullText.length <= maxChars) return fullText;

  // 超长页面按价格锚点行保留上下文窗口，避免尾部模型表被一刀截断
  const anchorRe =
    /\$|\b(?:mtok|per\s+1m|1m\s+tokens|million\s+tokens|input|output|cached|cache|context|200k|gemini|claude|gpt)\b/i;
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (anchorRe.test(lines[i])) {
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length - 1, i + 4);
      for (let j = start; j <= end; j++) {
        // 上下文补全行过长时不纳入，避免单行大段落挤占或阻断后续真实价格行
        if (j !== i && lines[j].length > 500) continue;
        keep[j] = 1;
      }
    }
  }

  const chunks = [];
  let total = 0;
  let inGap = false;
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) {
      inGap = true;
      continue;
    }
    const remaining = maxChars - total;
    if (remaining <= 32) break;
    let next = lines[i];
    if (next.length + 1 > remaining) {
      if (anchorRe.test(next)) {
        next = next.slice(0, remaining - 1);
      } else {
        inGap = true;
        continue;
      }
    }
    if (inGap && chunks.length > 0 && remaining > 5) {
      chunks.push('...');
      total += 4;
    }
    inGap = false;
    chunks.push(next);
    total += next.length + 1;
  }
  return chunks.join('\n');
}

export function detectBlockedOrEmptyPage(html, cleanText, rule) {
  if (/Just a moment|cf-browser-verification|Enable JavaScript and cookies to continue/i.test(html)) {
    return 'anti_bot_challenge';
  }
  if (cleanText.length < 250) {
    return 'empty_or_csr_shell';
  }
  if (rule && !rule.anchor.test(cleanText)) {
    return 'anchor_missing';
  }
  return null;
}

/**
 * 为 CSR 空壳文档页生成同路径 `.md` 回退地址（例如 aistudio.google.com/docs/pricing -> pricing.md）。
 */
export function buildMarkdownFallbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.endsWith('.md')) return null;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    if (!basePath) return null;
    parsed.pathname = `${basePath}.md`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function stripMarkdownTableCell(rawCell) {
  return String(rawCell ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\\([*_`~])/g, '$1')
    .replace(/[*†‡]+/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchWithRetry(
  fetchImpl,
  url,
  init = {},
  { retries = 2, baseDelayMs = 250, timeoutMs = 20_000 } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const attemptInit = timeoutMs > 0 && !init?.signal ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init;
      const res = await fetchImpl(url, attemptInit);
      const retryableStatus = res.status === 408 || res.status === 429 || res.status >= 500;
      if (!retryableStatus || attempt === retries) {
        return res;
      }
      if (baseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    } catch (err) {
      lastError = err;
      if (attempt === retries) throw err;
      if (baseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastError ?? new Error(`Fetch failed for ${url}`);
}

export function parseAntigravityHostModels(modelsMd, enterpriseMd = '') {
  const hostModels = new Map();
  const keys = new Set();
  const consumerKeys = new Set();
  const malformedKeys = [];

  const registerKeyVariants = (rawId, isConsumer) => {
    const norm = normalizeUpstreamModelKey(rawId);
    if (!norm || /^orchestrator\b/i.test(norm)) return null;
    const canonical = canonicalCatalogKeyForNewModel(norm);
    if (!VALID_HOST_MODEL_KEY_RE.test(canonical)) {
      if (!malformedKeys.includes(canonical)) malformedKeys.push(canonical);
      return null;
    }
    for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
      if (variant) keys.add(variant);
    }
    if (isConsumer) {
      consumerKeys.add(canonical);
    }
    return canonical;
  };

  const parseMarkdownSectionTable = (mdText, sectionHeaderRe) => {
    const text = String(mdText ?? '');
    if (!text) return { headers: [], rows: [] };
    const lines = text.split(/\r?\n/);
    let inSection = false;
    let headers = [];
    const rows = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^#{1,2}\s+/.test(trimmed)) {
        if (sectionHeaderRe.test(trimmed)) {
          inSection = true;
          continue;
        }
        if (inSection) break;
      }
      if (!inSection || !trimmed.startsWith('|')) continue;
      const cells = trimmed
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim());
      if (cells.length < 2) continue;
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (headers.length === 0 && /^model$/i.test(stripMarkdownTableCell(cells[0]))) {
        headers = cells.map((c) => stripMarkdownTableCell(c));
        continue;
      }
      rows.push(cells);
    }
    return { headers, rows };
  };

  const modelsTable = parseMarkdownSectionTable(modelsMd, /^##\s+Reasoning\s+model\b/i);
  const modelsEnterpriseIdx =
    modelsTable.headers.length >= 2 ? modelsTable.headers.findIndex((h) => /\benterprise\b/i.test(h)) : 4;
  const modelsConsumerIndices =
    modelsTable.headers.length >= 2
      ? modelsTable.headers
          .map((h, idx) => ({ h, idx }))
          .filter(
            ({ h, idx }) =>
              idx >= 1 &&
              idx !== modelsEnterpriseIdx &&
              !/\b(?:note|notes|context|window|identifier|cli|api)\b/i.test(h),
          )
          .map(({ idx }) => idx)
      : [1, 2, 3];

  for (const cells of modelsTable.rows) {
    const label = stripMarkdownTableCell(cells[0]);
    if (!label || /^orchestrator\b/i.test(label)) continue;
    const tierCols = modelsConsumerIndices.map((idx) => cells[idx] ?? '');
    const enterpriseCol = modelsEnterpriseIdx >= 0 ? (cells[modelsEnterpriseIdx] ?? '') : '';
    const consumerActive = tierCols.some((c) => c.includes('✅'));
    const enterpriseActive = enterpriseCol.includes('✅');
    if (!consumerActive && !enterpriseActive) continue;
    const canonical = registerKeyVariants(label, consumerActive);
    if (!canonical) continue;
    hostModels.set(canonical, {
      key: canonical,
      displayName: label,
      consumerActive,
      enterpriseActive,
      source: 'models.md',
    });
  }

  const enterpriseTable = parseMarkdownSectionTable(enterpriseMd, /^##\s+Supported\s+models\b/i);
  const entIdIdx =
    enterpriseTable.headers.length >= 2
      ? (() => {
          const hit = enterpriseTable.headers.findIndex((h) => /\b(?:identifier|cli|api)\b/i.test(h));
          return hit >= 1 ? hit : 1;
        })()
      : 1;
  const entFlagIdx =
    enterpriseTable.headers.length >= 2
      ? (() => {
          const hit = enterpriseTable.headers.findIndex((h) => /\benterprise\b/i.test(h));
          return hit >= 1 ? hit : enterpriseTable.headers.length - 1;
        })()
      : 2;

  for (const cells of enterpriseTable.rows) {
    const label = stripMarkdownTableCell(cells[0]);
    if (!label || /^orchestrator\b/i.test(label)) continue;
    const enterpriseCol = cells[entFlagIdx] ?? '';
    const enterpriseActive = enterpriseCol.includes('✅');
    const idRaw = String(cells[entIdIdx] ?? '').replace(/\\([*_`])/g, '$1');
    const idMatch = idRaw.match(/`([^`]+)`/);
    let cleanedId = idMatch?.[1] ?? '';
    if (cleanedId) {
      const trailingEffortSuffixRe =
        /-(?:<level>|tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)$/i;
      while (trailingEffortSuffixRe.test(cleanedId)) {
        cleanedId = cleanedId.replace(trailingEffortSuffixRe, '');
      }
      cleanedId = cleanedId.replace(/-preview$/i, '').trim();
    }
    const existing =
      hostModels.get(canonicalCatalogKeyForNewModel(normalizeUpstreamModelKey(label))) ??
      (cleanedId ? hostModels.get(canonicalCatalogKeyForNewModel(normalizeUpstreamModelKey(cleanedId))) : undefined);
    const isConsumer = Boolean(existing?.consumerActive);
    if (!enterpriseActive && !isConsumer) continue;
    const canonical = registerKeyVariants(label, isConsumer);
    if (cleanedId) {
      registerKeyVariants(cleanedId, isConsumer);
      if (idMatch[1].trim() !== cleanedId) {
        registerKeyVariants(idMatch[1].replace(/-(?:<level>)$/i, '').trim(), isConsumer);
      }
    }
    if (canonical && !hostModels.has(canonical)) {
      hostModels.set(canonical, {
        key: canonical,
        displayName: label,
        consumerActive: isConsumer,
        enterpriseActive,
        source: 'enterprise.md',
      });
    }
  }

  return { models: hostModels, keys, consumerKeys, malformedKeys };
}

/**
 * 将本地脱敏的 live-ide-models.json 快照并入 Antigravity 宿主清单，仅读取模型 id/display_name/disabled。
 */
export function mergeLiveHostSnapshot(antigravityHost, snapshot) {
  const base = antigravityHost ?? {
    models: new Map(),
    keys: new Set(),
    consumerKeys: new Set(),
    malformedKeys: [],
  };
  const rawModels = Array.isArray(snapshot?.models)
    ? snapshot.models
    : Array.isArray(snapshot)
      ? snapshot
      : [];
  const trailingEffortSuffixRe =
    /-(?:<level>|tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking)$/i;

  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || item.disabled === true) continue;
    const rawId = String(item.id ?? item.model_id ?? item.modelId ?? '').trim();
    if (!rawId || /^MODEL_PLACEHOLDER_/i.test(rawId) || /^orchestrator\b/i.test(rawId)) continue;
    let cleaned = rawId;
    while (trailingEffortSuffixRe.test(cleaned)) {
      cleaned = cleaned.replace(trailingEffortSuffixRe, '');
    }
    cleaned = cleaned.replace(/-preview$/i, '').trim();
    const norm = normalizeUpstreamModelKey(cleaned);
    if (!norm || /^orchestrator\b/i.test(norm) || /^gemini-pro-orchestrator\b/i.test(norm)) continue;
    const canonical = canonicalCatalogKeyForNewModel(norm);
    if (!VALID_HOST_MODEL_KEY_RE.test(canonical)) continue;
    for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
      if (variant) base.keys.add(variant);
    }
    base.consumerKeys.add(canonical);
    const cleanDisp = String(item.display_name ?? item.displayName ?? '')
      .replace(/\s*\([^)]*\)\s*$/, '')
      .trim();
    if (!base.models.has(canonical)) {
      base.models.set(canonical, {
        key: canonical,
        displayName: cleanDisp || canonical,
        consumerActive: true,
        enterpriseActive: false,
        source: 'live-snapshot',
      });
    } else if (cleanDisp && cleanDisp.toLowerCase() !== canonical.toLowerCase()) {
      const existing = base.models.get(canonical);
      if (existing && existing.displayName !== cleanDisp) {
        base.models.set(canonical, { ...existing, displayName: cleanDisp, source: 'live-snapshot' });
      }
    }
  }
  return base;
}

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
  // 1 秒缝隙容错保护（与 src/pricing.ts 对齐：23:59:59.000Z ~ 23:59:59.999Z 归属前一段）
  const gapMatch = intervals.find((iv) => {
    if (!iv?.validUntil) return false;
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : -Infinity;
    const u = Date.parse(iv.validUntil);
    return Number.isFinite(u) && nowMs >= f && nowMs >= u && nowMs <= u + 1000;
  });
  return gapMatch ?? null;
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
