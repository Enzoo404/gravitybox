import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPricingFeed } from './sync-pricing-feed.mjs';

const DEFAULT_CATALOG_PATH = new URL('../assets/model-catalog.json', import.meta.url);
const DEFAULT_FEED_PATH = new URL('../assets/pricing-feed.json', import.meta.url);
const DEFAULT_REPORT_PATH = new URL('../pricing-watch-alert.json', import.meta.url);
const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.8-flash';

const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const ANTIGRAVITY_MODELS_MD_URL = 'https://antigravity.google/docs/models.md';
const ANTIGRAVITY_ENTERPRISE_MD_URL = 'https://antigravity.google/docs/enterprise.md';

const MAX_PAGE_CHARS = 160_000;
const WARN_HORIZON_MS = 14 * 24 * 60 * 60 * 1000;
const RETIRED_EXPIRY_CUTOFF_MS = 30 * 24 * 60 * 60 * 1000;
const EXTRACTION_CACHE_VERSION = 1;
const EXTRACTION_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EXTRACTION_CACHE_PROMO_MARGIN_MS = 3 * 24 * 60 * 60 * 1000;
const VALID_HOST_MODEL_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;
const NON_STANDARD_QUOTE_CHANNEL_RE =
  /\b(?:batch\s+(?:api|mode|pricing|tier)|flex\s+(?:api|tier|pricing)|priority\s+(?:api|tier|pricing)|provisioned\s+throughput|audio\s+(?:input|output|tokens)|video\s+(?:input|output|tokens)|image\s+(?:output|generation)|tts|stt|realtime\s+api)\b/i;
const CONSENSUS_TOLERANCE = 0.01;
const CONSENSUS_ABS_EPSILON = 0.0005;
const MIN_PRICE_RATIO = 0.2;
const MAX_PRICE_RATIO = 3.0;
const MAX_SAFE_USD_PER_M = 500;
const MIN_TIER_MULTIPLIER = 1.1;
const MAX_TIER_MULTIPLIER = 4.0;
const MAX_PROMO_POST_MULTIPLIER = 5.0;

const VENDOR_CONTENT_ANCHORS = [
  { match: /cloud\.google\.com|ai\.google\.dev|aistudio\.google\.com/i, anchor: /gemini|token|pricing/i, vendor: 'Google' },
  { match: /anthropic\.com|platform\.claude\.com/i, anchor: /claude|million\s+tokens|mtok|pricing/i, vendor: 'Anthropic' },
  { match: /openai\.com/i, anchor: /gpt|token|pricing/i, vendor: 'OpenAI' },
];

// 内部实验/测试/别名衍生条目不做上游一对一自动调价，避免每日因上游无报价产生误报
const INTERNAL_DERIVATIVE_RE = /(?:^|[-_])(?:trial|control|tiered|safety[-_]le|exp[-_][a-z0-9]+|n|a|default)(?:$|[-_])/i;

// 仅作为新模型雷达候选的现代主流对话模型族，过滤老旧历史模型与非文本模态条目
const MODERN_RADAR_MODEL_RE = /^(?:gemini-(?:3\.[5-9]|(?:[4-9]|[1-9]\d+)(?:\.\d+)?)|claude-(?:(?:sonnet|opus|haiku|[a-z]{3,16})-(?:[4-9]|[1-9]\d+)|(?:[4-9]|[1-9]\d+)(?:[-.]\d+)?-(?:sonnet|opus|haiku|[a-z]{3,16}))|gpt-(?:4\.[5-9]|(?:[5-9]|[1-9]\d+)(?:\.\d+)?)|o(?:[3-9]|[1-9]\d+)(?:-|$))/i;
const IGNORED_RADAR_SUFFIX_RE = /(?:batch|audio|realtime|image|video|tts|stt|transcribe|embed|moderation|search|deep-research|computer-use|cyber-permissive|free|:free|:extended)/i;

// 常见目录 key 到官方/LiteLLM 常见别名的补充映射
const CATALOG_TO_UPSTREAM_ALIASES = {
  'gemini-4-carbon': ['gemini-4-carbon', 'gemini-4.0-carbon', 'gemini-4-pro'],
  'gemini-4-argon': ['gemini-4-argon', 'gemini-4.0-argon'],
  'gemini-4-neon': ['gemini-4-neon', 'gemini-4.0-neon'],
  'gemini-4-hydrogen': ['gemini-4-hydrogen', 'gemini-4.0-hydrogen'],
  'gemini-3.8-flash': ['gemini-3.8-flash'],
  'gemini-3.1-pro': ['gemini-3.1-pro', 'gemini-3.1-pro-preview'],
  'gemini-2.5-flash': ['gemini-2.5-flash'],
  'gemini-2.5-pro': ['gemini-2.5-pro'],
  'claude-opus-5-5': ['claude-opus-5-5', 'claude-5-5-opus', 'claude-opus-5.5'],
  'claude-sonnet-5-5': ['claude-sonnet-5-5', 'claude-5-5-sonnet', 'claude-sonnet-5.5'],
  'claude-opus-4-6': ['claude-opus-4-6', 'claude-4-6-opus', 'claude-opus-4.6'],
  'claude-sonnet-4-6': ['claude-sonnet-4-6', 'claude-4-6-sonnet', 'claude-sonnet-4.6'],
  'claude-3-7-sonnet': ['claude-3-7-sonnet', 'claude-3-7-sonnet-latest', 'claude-3-7-sonnet-20250219'],
  'claude-3-5-sonnet': ['claude-3-5-sonnet', 'claude-3-5-sonnet-latest', 'claude-3-5-sonnet-20241022'],
  'claude-3-5-haiku': ['claude-3-5-haiku', 'claude-3-5-haiku-latest', 'claude-3-5-haiku-20241022'],
  'gpt-4o': ['gpt-4o'],
  'gpt-4o-mini': ['gpt-4o-mini'],
  'gpt-oss-120b': ['gpt-oss-120b'],
};

const GEMINI_EXTRACTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    pageParsedOk: { type: 'BOOLEAN' },
    notes: { type: 'STRING' },
    models: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          catalogKey: { type: 'STRING' },
          officialModelName: { type: 'STRING' },
          inputPer1M: { type: 'NUMBER' },
          outputPer1M: { type: 'NUMBER' },
          cachedPer1M: { type: 'NUMBER' },
          cacheWritePer1M: { type: 'NUMBER' },
          hasContextTiers: { type: 'BOOLEAN' },
          hasMultipleContextTiers: { type: 'BOOLEAN' },
          contextThresholdTokens: { type: 'INTEGER' },
          tierInputPer1M: { type: 'NUMBER' },
          tierOutputPer1M: { type: 'NUMBER' },
          tierCachedPer1M: { type: 'NUMBER' },
          tierCacheWritePer1M: { type: 'NUMBER' },
          tierEvidenceQuote: { type: 'STRING' },
          promoValidUntil: { type: 'STRING' },
          postPromoInputPer1M: { type: 'NUMBER' },
          postPromoOutputPer1M: { type: 'NUMBER' },
          postPromoCachedPer1M: { type: 'NUMBER' },
          postPromoCacheWritePer1M: { type: 'NUMBER' },
          promoEvidenceQuote: { type: 'STRING' },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          evidenceQuote: { type: 'STRING' },
        },
        required: ['officialModelName', 'inputPer1M', 'outputPer1M', 'confidence', 'evidenceQuote'],
      },
    },
  },
  required: ['pageParsedOk', 'models'],
};

function roundRate(value) {
  return Math.round(Number(value) * 1e6) / 1e6;
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#36;/g, '$')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number.parseInt(n, 10);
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
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').replace(/\s*\|\s*/g, ' | ').trim())
    .filter((line) => line.length > 0);

  const fullText = lines.join('\n');
  if (fullText.length <= maxChars) return fullText;

  // 超长页面按价格锚点行保留上下文窗口，避免尾部模型表被一刀截断
  const anchorRe = /\$|\b(?:mtok|per\s+1m|1m\s+tokens|million\s+tokens|input|output|cached|cache|context|200k|gemini|claude|gpt)\b/i;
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

function stripMarkdownTableCell(rawCell) {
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

async function fetchWithRetry(fetchImpl, url, init = {}, { retries = 2, baseDelayMs = 250, timeoutMs = 20_000 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const attemptInit =
        timeoutMs > 0 && !init?.signal
          ? { ...init, signal: AbortSignal.timeout(timeoutMs) }
          : init;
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
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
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
    modelsTable.headers.length >= 2
      ? modelsTable.headers.findIndex((h) => /\benterprise\b/i.test(h))
      : 4;
  const modelsConsumerIndices =
    modelsTable.headers.length >= 2
      ? modelsTable.headers
          .map((h, idx) => ({ h, idx }))
          .filter(
            ({ h, idx }) =>
              idx >= 1 &&
              idx !== modelsEnterpriseIdx &&
              !/\b(?:note|notes|context|window|identifier|cli|api)\b/i.test(h)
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
    const cleanedId = idMatch?.[1]
      ? idMatch[1]
          .replace(/(?:-(?:<level>|tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking))+$/i, '')
          .replace(/-preview$/i, '')
          .trim()
      : '';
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
      });
    }
  }

  return { models: hostModels, keys, consumerKeys, malformedKeys };
}

const MONTH_PATTERNS = [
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

function extractMatchedNormalizedQuote(cleanText, rawQuote) {
  if (!cleanText || typeof cleanText !== 'string') return null;
  const normQuote = String(rawQuote ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (normQuote.length < 6) return null;
  const normText = cleanText.replace(/\s+/g, ' ').toLowerCase();
  const stripPipes = (s) => s.replace(/\s*\|\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const quoteMatched = normText.includes(normQuote) || stripPipes(normText).includes(stripPipes(normQuote));
  return quoteMatched ? normQuote : null;
}

function extractUsdPricesFromQuote(normQuote) {
  return [...normQuote.matchAll(/(?:\$|usd\s*)(\d+(?:,\d{3})*(?:\.\d+)?)/gi)]
    .map((m) => Number.parseFloat(m[1].replace(/,/g, '')))
    .filter((n) => Number.isFinite(n));
}

function quoteMatchesRates(priceNums, { input, output, cached, cacheWrite }) {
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

function normalizeIsoDateOnly(raw) {
  const m = String(raw ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (!m) return null;
  const y = Number.parseInt(m[1], 10);
  const mo = Number.parseInt(m[2], 10);
  const d = Number.parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function nextDayStartIso(isoDate) {
  const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  const nextMs = Date.UTC(y, m - 1, d) + 86_400_000;
  return new Date(nextMs).toISOString().slice(0, 10) + 'T00:00:00Z';
}

function quoteContainsThreshold(normQuote, thresholdTokens) {
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) return false;
  const forms = new Set([
    String(thresholdTokens),
    thresholdTokens.toLocaleString('en-US'),
  ]);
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

function quoteContainsDate(normQuote, isoDate) {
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

function quoteHasNonStandardChannel(normQuote, modelNorm = '') {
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
  if (!Number.isSafeInteger(item.contextThresholdTokens) || item.contextThresholdTokens < 10_000 || item.contextThresholdTokens > 10_000_000) {
    return false;
  }
  const rawQuote = typeof item.tierEvidenceQuote === 'string' && item.tierEvidenceQuote.trim()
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
  const rawQuote = typeof item.promoEvidenceQuote === 'string' && item.promoEvidenceQuote.trim()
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

function findActiveIntervalWithGapTolerance(intervals, nowMs) {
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

const TRANSITION_GRACE_WINDOW_MS = 72 * 3600 * 1000;

function getRecentlyExpiredPrevInterval(entry, nowMs = Date.now()) {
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

function isRecentTransitionRollback({ entry, officialValid, official, litellm, nowMs = Date.now() }) {
  const transition = getRecentlyExpiredPrevInterval(entry, nowMs);
  if (!transition) return null;
  const { prev } = transition;
  const officialHitsPrev =
    officialValid &&
    tupleMatchesRate(prev, official.inputPer1M, official.outputPer1M, official.cachedPer1M, official.cacheWritePer1M);
  const litellmHitsPrev =
    Boolean(litellm) &&
    tupleMatchesRate(prev, litellm.input, litellm.output, litellm.cached, litellm.cacheWrite);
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
    (iv) => iv && iv !== active && typeof iv.validUntil === 'string' && iv.validUntil.startsWith(promoDate)
  );
  if (!expired) return false;
  return (
    tupleMatchesRate(expired, official.inputPer1M, official.outputPer1M, official.cachedPer1M, official.cacheWritePer1M) &&
    tierMatchesRate(expired, true, official, null)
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

function getPendingFutureIntervals(entry, nowMs = Date.now()) {
  const intervals = Array.isArray(entry) ? entry : entry?.intervals;
  if (!Array.isArray(intervals)) return [];
  return intervals.filter((iv) => {
    const f = iv?.validFrom ? Date.parse(iv.validFrom) : NaN;
    return Number.isFinite(f) && f > nowMs;
  });
}

function tupleMatchesRate(rate, inputVal, outputVal, cachedVal, cacheWriteVal) {
  if (!rate) return false;
  if (!ratesClose(rate.input, inputVal) || !ratesClose(rate.output, outputVal)) return false;
  if (Number.isFinite(cachedVal) && !ratesClose(rate.cached, cachedVal)) return false;
  if (rate.cacheWrite !== undefined && Number.isFinite(cacheWriteVal) && !ratesClose(rate.cacheWrite, cacheWriteVal)) {
    return false;
  }
  return true;
}

function tierMatchesRate(rate, officialValid, official, litellm) {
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
      if (!ratesClose(primaryTier.input, official.tierInputPer1M) || !ratesClose(primaryTier.output, official.tierOutputPer1M)) {
        return false;
      }
      if (Number.isFinite(official.tierCachedPer1M) && !ratesClose(primaryTier.cached, official.tierCachedPer1M)) {
        return false;
      }
      if (primaryTier.cacheWrite !== undefined && Number.isFinite(official.tierCacheWritePer1M) && !ratesClose(primaryTier.cacheWrite, official.tierCacheWritePer1M)) {
        return false;
      }
    }
  }
  if (litellm?.contextTier && primaryTier && primaryTier.thresholdTokens === litellm.contextTier.thresholdTokens) {
    if (!ratesClose(primaryTier.input, litellm.contextTier.input) || !ratesClose(primaryTier.output, litellm.contextTier.output)) {
      return false;
    }
    if (Number.isFinite(litellm.contextTier.cached) && !ratesClose(primaryTier.cached, litellm.contextTier.cached)) {
      return false;
    }
    if (primaryTier.cacheWrite !== undefined && Number.isFinite(litellm.contextTier.cacheWrite) && !ratesClose(primaryTier.cacheWrite, litellm.contextTier.cacheWrite)) {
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
      (tupleMatchesRate(local, official.inputPer1M, official.outputPer1M, official.cachedPer1M, official.cacheWritePer1M) &&
        tierMatchesRate(local, true, official, null)) ||
      (tupleMatchesRate(iv, official.inputPer1M, official.outputPer1M, official.cachedPer1M, official.cacheWritePer1M) &&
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

export function ratesClose(a, b, tolerance = CONSENSUS_TOLERANCE) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const diff = Math.abs(a - b);
  if (diff <= CONSENSUS_ABS_EPSILON) return true;
  const denom = Math.max(Math.abs(a), Math.abs(b), 0.01);
  return diff / denom <= tolerance;
}

export function normalizeUpstreamModelKey(rawKey) {
  return String(rawKey ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:vertex_ai|gemini|google|anthropic|openai)\//i, '')
    .replace(/@.+$/, '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[*†‡]+/g, '')
    .replace(/[_\s]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function parseLiteLlmRates(data) {
  const map = new Map();
  const skipProviderOrChannelRe = /(?:^|\/)(?:bedrock|azure|azure_ai|sagemaker|together_ai|fireworks_ai|groq|deepseek|openrouter|databricks|snowflake|cohere|replicate|perplexity|baseten|deepinfra|lambda|cloudflare|mistral|voyage|palm)\b|(?:^|[\/_-])(?:us|eu|europe|asia|ap|me|sa)-(?:central|east|west|north|south|northeast|southeast)|(?:^|[-_/:])(?:batch|flex|priority|provisioned|audio|realtime|image|video|tts|stt|embed)(?:$|[-_/:])/i;
  const directProviderPriority = (key) => {
    if (/^(?:gemini|anthropic|openai)\//i.test(key)) return 3;
    if (!key.includes('/')) return 2;
    if (/^vertex_ai\//i.test(key)) return 1;
    return 0;
  };

  for (const [rawKey, spec] of Object.entries(data ?? {})) {
    if (!spec || typeof spec !== 'object') continue;
    if (skipProviderOrChannelRe.test(rawKey)) continue;
    const priority = directProviderPriority(rawKey);
    if (priority === 0) continue;

    const inPerM = Number(spec.input_cost_per_token) * 1_000_000;
    const outPerM = Number(spec.output_cost_per_token) * 1_000_000;
    if (!Number.isFinite(inPerM) || inPerM <= 0 || !Number.isFinite(outPerM) || outPerM <= 0) continue;

    const cleanKey = normalizeUpstreamModelKey(rawKey);
    if (!cleanKey) continue;

    const cachedRaw = Number(spec.cache_read_input_token_cost);
    const cacheWriteRaw = Number(spec.cache_creation_input_token_cost);
    const tierInRaw = Number(spec.input_cost_per_token_above_200k_tokens);
    const tierOutRaw = Number(spec.output_cost_per_token_above_200k_tokens);
    const tierCachedRaw = Number(spec.cache_read_input_token_cost_above_200k_tokens);
    const tierCwRaw = Number(spec.cache_creation_input_token_cost_above_200k_tokens);
    const hasAbove200k = Number.isFinite(tierInRaw) && tierInRaw > 0;
    const contextTier =
      hasAbove200k && Number.isFinite(tierOutRaw) && tierOutRaw > 0
        ? {
            thresholdTokens: 200_000,
            input: roundRate(tierInRaw * 1_000_000),
            output: roundRate(tierOutRaw * 1_000_000),
            ...(Number.isFinite(tierCachedRaw) && tierCachedRaw >= 0 ? { cached: roundRate(tierCachedRaw * 1_000_000) } : {}),
            ...(Number.isFinite(tierCwRaw) && tierCwRaw >= 0 ? { cacheWrite: roundRate(tierCwRaw * 1_000_000) } : {}),
          }
        : undefined;

    const maxInputRaw = Number(spec.max_input_tokens ?? spec.max_tokens);
    const contextWindow =
      Number.isSafeInteger(maxInputRaw) && maxInputRaw >= 4_096 && maxInputRaw <= 10_000_000
        ? maxInputRaw
        : undefined;

    const candidate = {
      rawKey,
      cleanKey,
      priority,
      input: roundRate(inPerM),
      output: roundRate(outPerM),
      ...(Number.isFinite(cachedRaw) && cachedRaw >= 0 ? { cached: roundRate(cachedRaw * 1_000_000) } : {}),
      ...(Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0 ? { cacheWrite: roundRate(cacheWriteRaw * 1_000_000) } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      hasContextTiers: hasAbove200k,
      ...(contextTier ? { contextTier } : {}),
      source: 'litellm',
    };

    const existing = map.get(cleanKey);
    if (!existing || candidate.priority > existing.priority) {
      map.set(cleanKey, candidate);
    }
  }
  return map;
}

export function parseOpenRouterRates(payload) {
  const map = new Map();
  for (const item of payload?.data ?? []) {
    const id = normalizeUpstreamModelKey(item?.id ?? '');
    if (!id || IGNORED_RADAR_SUFFIX_RE.test(id)) continue;
    const inPerM = Number(item?.pricing?.prompt) * 1_000_000;
    const outPerM = Number(item?.pricing?.completion) * 1_000_000;
    if (!Number.isFinite(inPerM) || inPerM <= 0 || !Number.isFinite(outPerM) || outPerM <= 0) continue;
    const cacheReadRaw = Number(item?.pricing?.input_cache_read);
    const cacheWriteRaw = Number(item?.pricing?.input_cache_write);
    const ctxRaw = Number(item?.context_length ?? item?.top_provider?.context_length);
    const contextWindow =
      Number.isSafeInteger(ctxRaw) && ctxRaw >= 4_096 && ctxRaw <= 10_000_000
        ? ctxRaw
        : undefined;
    map.set(id, {
      cleanKey: id,
      input: roundRate(inPerM),
      output: roundRate(outPerM),
      ...(Number.isFinite(cacheReadRaw) && cacheReadRaw >= 0 ? { cached: roundRate(cacheReadRaw * 1_000_000) } : {}),
      ...(Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0 ? { cacheWrite: roundRate(cacheWriteRaw * 1_000_000) } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      source: 'openrouter',
    });
  }
  return map;
}

const CLAUDE_FAMILY_TOKEN_SRC =
  '(?!thinking|preview|trial|latest|high|medium|low|max|minimal|xhigh|xlow|extra|tiered|fast|batch|exp)[a-z]{3,16}';
const CLAUDE_FAMILY_HYPHEN_RE = new RegExp(`^(claude-${CLAUDE_FAMILY_TOKEN_SRC}-)(\\d+)\\.(\\d+)$`, 'i');
const CLAUDE_FAMILY_DOT_RE = new RegExp(`^(claude-${CLAUDE_FAMILY_TOKEN_SRC}-)(\\d+)-(\\d+)$`, 'i');
const CLAUDE_FAMILY_FWD_RE = new RegExp(`^claude-(${CLAUDE_FAMILY_TOKEN_SRC})-(\\d+)[.-](\\d+)$`, 'i');
const CLAUDE_FAMILY_REV_RE = new RegExp(`^claude-(\\d+)[.-](\\d+)-(${CLAUDE_FAMILY_TOKEN_SRC})$`, 'i');

function expandCanonicalVariants(normKey) {
  if (!normKey) return [];
  const out = new Set([normKey]);
  const claudeHyphen = normKey.replace(CLAUDE_FAMILY_HYPHEN_RE, '$1$2-$3');
  if (claudeHyphen !== normKey) out.add(claudeHyphen);
  const claudeDot = normKey.replace(CLAUDE_FAMILY_DOT_RE, '$1$2.$3');
  if (claudeDot !== normKey) out.add(claudeDot);
  const claudeMatch =
    normKey.match(CLAUDE_FAMILY_FWD_RE) ??
    (() => {
      const rev = normKey.match(CLAUDE_FAMILY_REV_RE);
      return rev ? [rev[0], rev[3], rev[1], rev[2]] : null;
    })();
  if (claudeMatch) {
    const tier = claudeMatch[1].toLowerCase();
    const major = claudeMatch[2];
    const minor = claudeMatch[3];
    out.add(`claude-${tier}-${major}-${minor}`);
    out.add(`claude-${tier}-${major}.${minor}`);
    out.add(`claude-${major}-${minor}-${tier}`);
    out.add(`claude-${major}.${minor}-${tier}`);
  }
  return [...out];
}

function lookupUpstreamByNormalizedId(normId, map) {
  for (const candidate of expandCanonicalVariants(normId)) {
    if (map.has(candidate)) return map.get(candidate);
  }
  return null;
}

function lookupUpstreamForCatalogKey(key, map) {
  const candidates = [key, ...(CATALOG_TO_UPSTREAM_ALIASES[key] ?? [])].map((s) => normalizeUpstreamModelKey(s));
  for (const candidate of candidates) {
    const hit = lookupUpstreamByNormalizedId(candidate, map);
    if (hit) return hit;
  }
  return null;
}

function buildGeminiGenerationConfig(model) {
  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: GEMINI_EXTRACTION_SCHEMA,
  };
  // Gemini 3.6+ / 4.x+ 非 lite 文本模型支持 thinkingLevel='low'，避免默认 medium/high 思考拉高输出计费
  if (/^gemini-(?:3\.(?:[6-9]|\d{2})|[4-9]|[1-9]\d+)/i.test(model) && !/(?:lite|tts|image|live)/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  }
  return generationConfig;
}

export async function extractPricesWithGemini({
  url,
  vendor,
  cleanText,
  targetModels,
  apiKey,
  model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  fallbackModel = process.env.GEMINI_FALLBACK_MODEL ?? DEFAULT_GEMINI_FALLBACK_MODEL,
  fetchImpl = fetch,
  nowMs = Date.now(),
  retryBaseDelayMs = 2000,
}) {
  const modelListText = targetModels
    .map((m) => `- catalogKey: "${m.key}", displayName: "${m.displayName}"`)
    .join('\n');

  const prompt = [
    `You are auditing official LLM API pricing from ${vendor} (${url}).`,
    'Extract ONLY standard pay-as-you-go Global/Standard API text token pricing in USD per 1M tokens.',
    'Ignore Batch API, Provisioned Throughput, regional premiums, audio/image/video modalities, and deprecated models unless listed below.',
    `Today's date is ${new Date(nowMs).toISOString().slice(0, 10)} (UTC). If a promotional rate's stated end date is before today and the page states the standard list prices, report the standard list prices as the current inputPer1M/outputPer1M/cachedPer1M and do NOT set promoValidUntil; if the page does not state them, still set promoValidUntil so the expired promo can be recognized.`,
    'If a model has single-threshold long-context tiered pricing (e.g. >100k or >200k tokens), record base rates in inputPer1M/outputPer1M/cachedPer1M/cacheWritePer1M, set hasContextTiers=true and contextThresholdTokens (integer token threshold), record high-tier rates in tierInputPer1M/tierOutputPer1M/tierCachedPer1M/tierCacheWritePer1M, and include a verbatim tierEvidenceQuote containing the threshold and $-prefixed tier prices. If there are 2 or more separate context tier breakpoints, set hasMultipleContextTiers=true.',
    'If a model has a limited-time promotional rate with an explicit end date, set promoValidUntil (YYYY-MM-DD); if the page also explicitly states the post-promotion standard list prices, populate postPromoInputPer1M/postPromoOutputPer1M/postPromoCachedPer1M/postPromoCacheWritePer1M and include a verbatim promoEvidenceQuote containing the end date and $-prefixed standard prices.',
    'Also extract any NEW flagship chat models on this page that are not in the target list below (leave catalogKey empty for genuinely new models).',
    'For each extracted model, include a short verbatim quote from the page in evidenceQuote (<= 160 chars) that contains the model name and $-prefixed base prices (input, output, and any listed cached or cache write rates). Never guess missing numbers.',
    '',
    'Target catalog models to look for on this page:',
    modelListText || '(none)',
    '',
    'Cleaned pricing page text:',
    cleanText,
  ].join('\n');

  const candidateModels = [model];
  if (fallbackModel && fallbackModel !== model) {
    candidateModels.push(fallbackModel);
  }

  let lastError = null;
  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const activeModel = candidateModels[mIdx];
    const maxAttempts = mIdx === 0 ? 2 : 2;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: buildGeminiGenerationConfig(activeModel),
          }),
          signal: AbortSignal.timeout(45_000),
        });
        if (!res.ok) {
          const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim();
          const err = new Error(`Gemini API HTTP ${res.status} (${activeModel}): ${text.slice(0, 200)}`);
          if (res.status === 408 || res.status === 429 || res.status >= 500) {
            lastError = err;
            if (attempt + 1 < maxAttempts && retryBaseDelayMs > 0) {
              await new Promise((r) => setTimeout(r, retryBaseDelayMs * (attempt + 1)));
            }
            continue;
          }
          err.nonRetryable = true;
          throw err;
        }
        const payload = await res.json();
        const rawJsonText = payload?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
        if (!rawJsonText) throw new Error('Gemini API returned empty content');
        const parsed = JSON.parse(rawJsonText);
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
          throw new Error('Gemini API JSON missing models array');
        }
        const um = payload?.usageMetadata;
        Object.defineProperty(parsed, '__usageMetadata', {
          value: {
            model: activeModel,
            promptTokenCount: Number(um?.promptTokenCount) || 0,
            thoughtsTokenCount: Number(um?.thoughtsTokenCount) || 0,
            candidatesTokenCount: Number(um?.candidatesTokenCount) || 0,
            totalTokenCount: Number(um?.totalTokenCount) || 0,
            hasTokens: Boolean(um && typeof um === 'object'),
          },
          enumerable: false,
          configurable: true,
        });
        return parsed;
      } catch (err) {
        lastError = err;
        if (err?.nonRetryable) throw err;
        if (attempt + 1 < maxAttempts && retryBaseDelayMs > 0) {
          await new Promise((r) => setTimeout(r, Math.max(800, Math.floor(retryBaseDelayMs / 2)) * (attempt + 1)));
        }
      }
    }
  }
  throw lastError ?? new Error('Gemini API extraction failed');
}

/**
 * 对单个模型评估本地价格 vs 官网提取 vs LiteLLM 共识门禁，返回：
 * - status: 'unchanged' | 'green' | 'yellow'
 */
export function evaluateModelConsensus({
  key,
  localEntry,
  official,
  litellm,
  openrouter,
  nowMs = Date.now(),
}) {
  const local = resolveCurrentRate(localEntry, nowMs);
  if (!local) return { key, status: 'unchanged' };

  const officialValidRaw =
    official &&
    official.confidence !== 'low' &&
    Number.isFinite(official.inputPer1M) &&
    official.inputPer1M > 0 &&
    Number.isFinite(official.outputPer1M) &&
    official.outputPer1M > 0;
  // 官网仍展示已过期促销价：忽略该报价，仅按 LiteLLM 与本地当前区间比对（避免每日误报黄灯）。
  const officialStalePromo = Boolean(
    officialValidRaw && isStaleExpiredPromoQuote({ entry: localEntry, official, nowMs })
  );
  const officialValid = officialStalePromo ? false : officialValidRaw;

  const localPrimaryTier =
    Array.isArray(local.contextTiers) && local.contextTiers.length > 0 ? local.contextTiers[0] : null;
  const officialHasTierNums =
    Boolean(officialValid) &&
    Number.isFinite(official.tierInputPer1M) &&
    official.tierInputPer1M > 0 &&
    Number.isFinite(official.tierOutputPer1M) &&
    official.tierOutputPer1M > 0;
  const officialTierDiffers =
    Boolean(officialValid && localPrimaryTier && officialHasTierNums) &&
    ((Number.isSafeInteger(official.contextThresholdTokens) &&
      official.contextThresholdTokens > 0 &&
      official.contextThresholdTokens !== localPrimaryTier.thresholdTokens) ||
      !ratesClose(localPrimaryTier.input, official.tierInputPer1M) ||
      !ratesClose(localPrimaryTier.output, official.tierOutputPer1M) ||
      (Number.isFinite(official.tierCachedPer1M) && !ratesClose(localPrimaryTier.cached, official.tierCachedPer1M)) ||
      (localPrimaryTier.cacheWrite !== undefined &&
        Number.isFinite(official.tierCacheWritePer1M) &&
        !ratesClose(localPrimaryTier.cacheWrite, official.tierCacheWritePer1M)));

  const promoDateChanged = Boolean(
    officialValid &&
      official.promoValidUntil &&
      (() => {
        const existingUntil = local.validUntil ?? local.provenance?.validUntil ?? '';
        return !existingUntil || !existingUntil.startsWith(official.promoValidUntil.slice(0, 10));
      })()
  );

  const officialHasNewCacheWrite = Boolean(
    officialValid &&
      local.cacheWrite === undefined &&
      Number.isFinite(official.cacheWritePer1M) &&
      official.cacheWritePer1M > 0
  );
  const litellmHasNewCacheWrite = Boolean(
    litellm &&
      local.cacheWrite === undefined &&
      Number.isFinite(litellm.cacheWrite) &&
      litellm.cacheWrite > 0
  );

  const officialDiffers =
    officialValid &&
    (!ratesClose(local.input, official.inputPer1M) ||
      !ratesClose(local.output, official.outputPer1M) ||
      (Number.isFinite(official.cachedPer1M) && !ratesClose(local.cached, official.cachedPer1M)) ||
      (local.cacheWrite !== undefined &&
        Number.isFinite(official.cacheWritePer1M) &&
        !ratesClose(local.cacheWrite, official.cacheWritePer1M)) ||
      officialHasNewCacheWrite ||
      officialTierDiffers ||
      official.hasMultipleContextTiers === true ||
      promoDateChanged);

  const litellmTierDiffers =
    Boolean(litellm?.contextTier && localPrimaryTier && localPrimaryTier.thresholdTokens === litellm.contextTier.thresholdTokens) &&
    (!ratesClose(localPrimaryTier.input, litellm.contextTier.input) ||
      !ratesClose(localPrimaryTier.output, litellm.contextTier.output) ||
      (Number.isFinite(litellm.contextTier.cached) && !ratesClose(localPrimaryTier.cached, litellm.contextTier.cached)) ||
      (localPrimaryTier.cacheWrite !== undefined &&
        Number.isFinite(litellm.contextTier.cacheWrite) &&
        !ratesClose(localPrimaryTier.cacheWrite, litellm.contextTier.cacheWrite)));

  const litellmDiffers =
    litellm &&
    (!ratesClose(local.input, litellm.input) ||
      !ratesClose(local.output, litellm.output) ||
      (Number.isFinite(litellm.cached) && !ratesClose(local.cached, litellm.cached)) ||
      (local.cacheWrite !== undefined &&
        Number.isFinite(litellm.cacheWrite) &&
        !ratesClose(local.cacheWrite, litellm.cacheWrite)) ||
      litellmHasNewCacheWrite ||
      litellmTierDiffers);

  if (!officialDiffers && !litellmDiffers) {
    return { key, status: 'unchanged', local, official, litellm, openrouter, ...(officialStalePromo ? { officialStalePromo: true } : {}) };
  }

  if (isAccountedByFutureInterval({ local, entry: localEntry, officialValid, official, litellm, nowMs })) {
    return { key, status: 'unchanged', local, official, litellm, openrouter };
  }

  const reasons = [];
  const recentRollback = isRecentTransitionRollback({ entry: localEntry, officialValid, official, litellm, nowMs });
  if (recentRollback) {
    reasons.push(
      `当前处于预定调价过渡宽限期（原区间刚于 ${String(recentRollback.prev.validUntil).slice(0, 10)} 结束，上游仍报旧区间价格），禁止自动回滚，需人工复核`
    );
  }
  const officialSelfVerified = Boolean(
    officialValid && official.confidence === 'high' && official.evidenceVerified === true
  );
  if (officialStalePromo) {
    reasons.push(`官网仍展示已过期促销价（截止 ${normalizeIsoDateOnly(official.promoValidUntil)}），已忽略；仅 LiteLLM 存在偏移`);
  } else if (!officialValid) {
    reasons.push('官网未抓到高/中置信度有效价格（仅 LiteLLM 存在偏移）');
  }
  if (!litellm && !officialSelfVerified) reasons.push('LiteLLM 缺少对应通道报价（且官网证据未通过原文核验）');

  if (officialValid && !litellm) {
    if (local.cached > 0 && !Number.isFinite(official.cachedPer1M)) {
      reasons.push('LiteLLM 缺失且官网未提取 cached 报价，无法单源自证');
    }
    if (local.cacheWrite !== undefined && local.cacheWrite > 0 && !Number.isFinite(official.cacheWritePer1M)) {
      reasons.push('本地已配置cacheWrite且官网未提取cacheWrite报价，无法单源自证');
    }
    if (
      local.cacheWrite !== undefined &&
      Number.isFinite(official.cacheWritePer1M) &&
      !ratesClose(local.cacheWrite, official.cacheWritePer1M) &&
      !officialSelfVerified
    ) {
      reasons.push('cacheWrite变动但LiteLLM缺失且官网未通过原文核验');
    }
    if (officialHasNewCacheWrite && !officialSelfVerified) {
      reasons.push('官网新增cacheWrite报价但未通过原文核验，需人工复核');
    }
  }

  if (officialValid && litellm) {
    if (!ratesClose(official.inputPer1M, litellm.input) || !ratesClose(official.outputPer1M, litellm.output)) {
      reasons.push(`官网($${official.inputPer1M}/$${official.outputPer1M})与LiteLLM($${litellm.input}/$${litellm.output})偏差>1%`);
    }
    const offCached = Number.isFinite(official.cachedPer1M) ? official.cachedPer1M : null;
    const ltCached = Number.isFinite(litellm.cached) ? litellm.cached : null;
    if (offCached !== null && ltCached !== null && !ratesClose(offCached, ltCached)) {
      reasons.push(`官网cached($${offCached})与LiteLLM($${ltCached})偏差>1%`);
    } else if (offCached === null && ltCached !== null && !ratesClose(local.cached, ltCached)) {
      reasons.push('官网缺少cached报价无法交叉印证');
    } else if (offCached !== null && ltCached === null && !officialSelfVerified && !ratesClose(local.cached, offCached)) {
      reasons.push('LiteLLM缺少cached报价无法交叉印证');
    }

    if (local.cacheWrite !== undefined || officialHasNewCacheWrite || litellmHasNewCacheWrite) {
      const offCw = Number.isFinite(official.cacheWritePer1M) ? official.cacheWritePer1M : null;
      const ltCw = Number.isFinite(litellm.cacheWrite) ? litellm.cacheWrite : null;
      if (local.cacheWrite !== undefined && local.cacheWrite > 0 && offCw === null) {
        reasons.push('本地已配置cacheWrite但双源未能一致印证');
      } else if (offCw !== null && ltCw !== null && !ratesClose(offCw, ltCw)) {
        reasons.push(`官网cacheWrite($${offCw})与LiteLLM($${ltCw})偏差>1%`);
      } else if (
        offCw !== null &&
        ltCw === null &&
        (local.cacheWrite === undefined || !ratesClose(local.cacheWrite, offCw)) &&
        !officialSelfVerified
      ) {
        reasons.push('本地已配置cacheWrite但双源未能一致印证');
      } else if (
        offCw === null &&
        ltCw !== null &&
        ltCw > 0 &&
        (local.cacheWrite === undefined || !ratesClose(local.cacheWrite, ltCw))
      ) {
        reasons.push(`LiteLLM含cacheWrite($${ltCw})但官网未提取对应报价，需人工复核`);
      }
    }
  }

  let verifiedContextTiers = Array.isArray(local.contextTiers) ? local.contextTiers : undefined;
  if (officialValid) {
    const inRatio = official.inputPer1M / Math.max(0.0001, local.input);
    const outRatio = official.outputPer1M / Math.max(0.0001, local.output);
    if (
      inRatio < MIN_PRICE_RATIO ||
      inRatio > MAX_PRICE_RATIO ||
      outRatio < MIN_PRICE_RATIO ||
      outRatio > MAX_PRICE_RATIO
    ) {
      reasons.push(`价格波动比例(${inRatio.toFixed(2)}x / ${outRatio.toFixed(2)}x)超出0.2x~3.0x安全阈值`);
    }
    if (
      official.inputPer1M > MAX_SAFE_USD_PER_M ||
      official.outputPer1M > MAX_SAFE_USD_PER_M ||
      (Number.isFinite(official.cachedPer1M) && (official.cachedPer1M < 0 || official.cachedPer1M > MAX_SAFE_USD_PER_M)) ||
      (Number.isFinite(official.cacheWritePer1M) && (official.cacheWritePer1M < 0 || official.cacheWritePer1M > MAX_SAFE_USD_PER_M))
    ) {
      reasons.push(`提取单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    }

    const localHasTiers = Array.isArray(local.contextTiers) && local.contextTiers.length > 0;
    if (Boolean(official.hasContextTiers) !== localHasTiers) {
      reasons.push('contextTiers阶梯结构与本地不一致');
    } else if (official.hasMultipleContextTiers === true) {
      reasons.push('检测到多段长上下文阶梯价，需人工复核');
    } else if (officialTierDiffers) {
      if (local.contextTiers.length > 1) {
        reasons.push(`多段长上下文阶梯价变动(官网 >${official.contextThresholdTokens || localPrimaryTier.thresholdTokens}: $${official.tierInputPer1M}/$${official.tierOutputPer1M}，需人工交叉复核)`);
      } else {
        const baseCwCandidate =
          local.cacheWrite !== undefined
            ? Number.isFinite(official.cacheWritePer1M)
              ? official.cacheWritePer1M
              : local.cacheWrite
            : official.cacheWritePer1M;
        const tierRes = evaluateVerifiedContextTier({
          baseInput: roundRate(official.inputPer1M),
          baseOutput: roundRate(official.outputPer1M),
          baseCacheWrite: Number.isFinite(baseCwCandidate) ? baseCwCandidate : undefined,
          official,
          litellm,
        });
        if (!tierRes.ok) {
          reasons.push(
            `长上下文阶梯价变动(官网 >${official.contextThresholdTokens || localPrimaryTier.thresholdTokens}: $${official.tierInputPer1M}/$${official.tierOutputPer1M}：${tierRes.reasons.join('、')})`
          );
        } else {
          const tierInRatio = tierRes.tier.input / Math.max(0.0001, localPrimaryTier.input);
          const tierOutRatio = tierRes.tier.output / Math.max(0.0001, localPrimaryTier.output);
          if (
            tierInRatio < MIN_PRICE_RATIO ||
            tierInRatio > MAX_PRICE_RATIO ||
            tierOutRatio < MIN_PRICE_RATIO ||
            tierOutRatio > MAX_PRICE_RATIO
          ) {
            reasons.push(`长上下文阶梯价波动比例(${tierInRatio.toFixed(2)}x / ${tierOutRatio.toFixed(2)}x)超出0.2x~3.0x安全阈值`);
          } else {
            verifiedContextTiers = [tierRes.tier];
          }
        }
      }
    }
    if (official.promoValidUntil) {
      const existingUntil = local.validUntil ?? local.provenance?.validUntil ?? '';
      if (!existingUntil || !existingUntil.startsWith(official.promoValidUntil.slice(0, 10))) {
        reasons.push(`检测到促销截止日(${official.promoValidUntil})变动`);
      }
    }
  }

  if (hasPendingFutureInterval(localEntry, nowMs)) {
    reasons.push('本地已配置未来生效区间，拒绝自动覆盖');
  }

  if (reasons.length > 0) {
    return {
      key,
      status: 'yellow',
      reasons,
      local,
      official: officialValid ? official : null,
      litellm,
      openrouter,
    };
  }

  const nextCached = Number.isFinite(official.cachedPer1M)
    ? roundRate(official.cachedPer1M)
    : Number.isFinite(litellm?.cached)
      ? roundRate(litellm.cached)
      : local.cached;

  const nextCacheWrite =
    local.cacheWrite !== undefined
      ? Number.isFinite(official.cacheWritePer1M)
        ? roundRate(official.cacheWritePer1M)
        : local.cacheWrite
      : Number.isFinite(official.cacheWritePer1M) &&
          ((Number.isFinite(litellm?.cacheWrite) && ratesClose(official.cacheWritePer1M, litellm.cacheWrite)) ||
            (!litellm && officialSelfVerified))
        ? roundRate(official.cacheWritePer1M)
        : undefined;

  return {
    key,
    status: 'green',
    local,
    official,
    litellm,
    openrouter,
    proposed: {
      input: roundRate(official.inputPer1M),
      output: roundRate(official.outputPer1M),
      cached: nextCached,
      ...(nextCacheWrite !== undefined ? { cacheWrite: nextCacheWrite } : {}),
      ...(Array.isArray(verifiedContextTiers) ? { contextTiers: verifiedContextTiers } : {}),
    },
  };
}

export function bumpCatalogVersion(currentVersion, todayDate) {
  const ver = String(currentVersion ?? '').trim();
  if (!ver || ver < todayDate) return todayDate;
  if (ver === todayDate) return `${todayDate}-r2`;
  const m = ver.match(new RegExp(`^${todayDate}-r(\\d+)$`));
  if (m) return `${todayDate}-r${Number.parseInt(m[1], 10) + 1}`;
  if (ver.startsWith(todayDate)) return `${todayDate}-r2`;
  return todayDate;
}

function stripVolatileProvenanceFields(prov) {
  if (!prov || typeof prov !== 'object' || Array.isArray(prov)) return prov;
  const { checkedAt: _checkedAt, conditions: _conditions, conditionsEn: _conditionsEn, ...rest } = prov;
  return rest;
}

function normalizePriceEntryForSemanticDiff(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  if (Array.isArray(entry)) {
    return entry.map((iv) => normalizePriceEntryForSemanticDiff(iv));
  }
  const normalized = { ...entry };
  if (normalized.provenance) {
    normalized.provenance = stripVolatileProvenanceFields(normalized.provenance);
  }
  if (Array.isArray(normalized.intervals)) {
    normalized.intervals = normalized.intervals.map((iv) => normalizePriceEntryForSemanticDiff(iv));
  }
  return normalized;
}

function normalizeCatalogForSemanticDiff(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return null;
  const { pricingVersion: _ver, pricingUpdatedAt: _updatedAt, prices, ...rest } = catalog;
  const normalizedPrices = {};
  if (prices && typeof prices === 'object' && !Array.isArray(prices)) {
    for (const [k, v] of Object.entries(prices)) {
      normalizedPrices[k] = normalizePriceEntryForSemanticDiff(v);
    }
  }
  return { ...rest, prices: normalizedPrices };
}

function stableJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',')}]`;
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

export function hasSemanticCatalogChanges(prevCatalog, nextCatalog) {
  const prevNorm = normalizeCatalogForSemanticDiff(prevCatalog);
  const nextNorm = normalizeCatalogForSemanticDiff(nextCatalog);
  if (!prevNorm || !nextNorm) return true;
  return stableJson(prevNorm) !== stableJson(nextNorm);
}

export function canonicalCatalogKeyForNewModel(normId) {
  return String(normId ?? '')
    .trim()
    .toLowerCase()
    .replace(CLAUDE_FAMILY_REV_RE, 'claude-$3-$1-$2')
    .replace(CLAUDE_FAMILY_HYPHEN_RE, '$1$2-$3');
}

export function buildAutoStagedAliases(modelId) {
  const clean = String(modelId ?? '').trim().toLowerCase();
  const match = clean.match(/^gemini-((?:[4-9]|[1-9]\d+)(?:\.\d+)?)-([a-z][a-z0-9]*)$/);
  if (!match) return {};
  const codename = match[2];
  const cap = codename.charAt(0).toUpperCase() + codename.slice(1);
  return {
    [`gemini-pro-orchestrator-${codename}`]: clean,
    [`orchestrator (${codename})`]: clean,
    [`Orchestrator (${cap})`]: clean,
    [`${clean}-tiered`]: clean,
    [`${clean}-tiered-low`]: clean,
    [`${clean}-tiered-medium`]: clean,
    [`${clean}-tiered-high`]: clean,
    [`${clean}-tiered-xhigh`]: clean,
    [`${clean}-tiered-extra`]: clean,
    [`${clean}-tiered-extra-high`]: clean,
  };
}

export function formatCanonicalModelDisplayName(modelId, officialModelName) {
  const cleaned = String(officialModelName ?? '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/[*†‡]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned) return cleaned;
  return String(modelId ?? '')
    .split('-')
    .map((p) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : p))
    .join(' ');
}

function inferPlatformLabels(vendor, url) {
  if (vendor === 'Google' || /cloud\.google\.com|ai\.google\.dev/i.test(String(url))) {
    return { platform: 'Google Cloud 标准 Global API', platformEn: 'Google Cloud Standard Global API' };
  }
  if (vendor === 'Anthropic' || /anthropic\.com|claude\.com/i.test(String(url))) {
    return { platform: 'Anthropic 标准 API', platformEn: 'Anthropic Standard API' };
  }
  if (vendor === 'OpenAI' || /openai\.com/i.test(String(url))) {
    return { platform: 'OpenAI 标准 API', platformEn: 'OpenAI Standard API' };
  }
  return { platform: `${vendor} 标准 API`, platformEn: `${vendor} Standard API` };
}

export function evaluateVerifiedContextTier({ baseInput, baseOutput, baseCacheWrite, official, litellm }) {
  if (official?.hasMultipleContextTiers === true) {
    return { ok: false, reasons: ['含多段长上下文阶梯价，需人工复核'] };
  }
  const thresholdTokens = official?.contextThresholdTokens;
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens < 10_000 || thresholdTokens > 10_000_000) {
    return { ok: false, reasons: ['长上下文阶梯缺少合法 thresholdTokens（需 10k~10M 整数）'] };
  }
  const tierIn = official?.tierInputPer1M;
  const tierOut = official?.tierOutputPer1M;
  if (!Number.isFinite(tierIn) || tierIn <= 0 || !Number.isFinite(tierOut) || tierOut <= 0) {
    return { ok: false, reasons: ['长上下文阶梯缺少有效 input/output 单价'] };
  }
  if (tierIn > MAX_SAFE_USD_PER_M || tierOut > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`长上下文阶梯单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  if (Number.isFinite(baseInput) && baseInput > 0 && Number.isFinite(baseOutput) && baseOutput > 0) {
    const inMult = tierIn / baseInput;
    const outMult = tierOut / baseOutput;
    if (
      tierIn <= baseInput ||
      tierOut <= baseOutput ||
      inMult < MIN_TIER_MULTIPLIER ||
      inMult > MAX_TIER_MULTIPLIER ||
      outMult < MIN_TIER_MULTIPLIER ||
      outMult > MAX_TIER_MULTIPLIER
    ) {
      return {
        ok: false,
        reasons: [`长上下文阶梯倍率(${inMult.toFixed(2)}x / ${outMult.toFixed(2)}x)超出${MIN_TIER_MULTIPLIER}x~${MAX_TIER_MULTIPLIER}x合理范围`],
      };
    }
  }

  const ltRawTier = litellm?.contextTier ?? null;
  if (ltRawTier && ltRawTier.thresholdTokens !== thresholdTokens) {
    return {
      ok: false,
      reasons: [`长上下文阈值(${thresholdTokens})与LiteLLM(${ltRawTier.thresholdTokens})不一致`],
    };
  }
  const ltTier = ltRawTier && ltRawTier.thresholdTokens === thresholdTokens ? ltRawTier : null;
  const tierSelfVerified = Boolean(official?.confidence === 'high' && official?.tierEvidenceVerified === true);
  const reasons = [];

  if (!ltTier && !tierSelfVerified) {
    reasons.push('LiteLLM 缺少对应阶梯报价（且官网阶梯证据未通过原文核验）');
  } else if (ltTier && (!ratesClose(tierIn, ltTier.input) || !ratesClose(tierOut, ltTier.output))) {
    reasons.push(`官网阶梯($${tierIn}/$${tierOut})与LiteLLM($${ltTier.input}/$${ltTier.output})偏差>1%`);
  }

  const offTierCached = Number.isFinite(official?.tierCachedPer1M) && official.tierCachedPer1M >= 0 ? official.tierCachedPer1M : null;
  const ltTierCached = ltTier && Number.isFinite(ltTier.cached) && ltTier.cached >= 0 ? ltTier.cached : null;
  if (offTierCached !== null && offTierCached > MAX_SAFE_USD_PER_M) {
    reasons.push(`长上下文阶梯 cached 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
  }
  if (offTierCached !== null && ltTierCached !== null && !ratesClose(offTierCached, ltTierCached)) {
    reasons.push(`官网阶梯cached($${offTierCached})与LiteLLM($${ltTierCached})偏差>1%`);
  } else if (offTierCached === null && ltTierCached === null) {
    reasons.push('官网与 LiteLLM 均缺少长上下文阶梯 cached 报价，拒绝静默置零');
  }

  const offTierCwRaw = official?.tierCacheWritePer1M;
  const offTierCw = Number.isFinite(offTierCwRaw) && offTierCwRaw > 0 ? offTierCwRaw : null;
  const ltTierCw = ltTier && Number.isFinite(ltTier.cacheWrite) && ltTier.cacheWrite >= 0 ? ltTier.cacheWrite : null;
  if (offTierCw !== null) {
    if (offTierCw > MAX_SAFE_USD_PER_M) {
      reasons.push(`长上下文阶梯 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    } else if ((ltTierCw !== null && !ratesClose(offTierCw, ltTierCw)) || (ltTierCw === null && !tierSelfVerified)) {
      reasons.push('官网长上下文阶梯含未经 LiteLLM 一致确认的 cacheWrite');
    }
  } else if (ltTierCw !== null && ltTierCw > 0) {
    reasons.push(`LiteLLM 阶梯含 cacheWrite($${ltTierCw}) 但官网未提取到对应报价，需人工复核`);
  } else if (baseCacheWrite !== undefined && baseCacheWrite > 0) {
    reasons.push('基础单价已配置 cacheWrite 但长上下文阶梯缺少对应 tierCacheWrite 报价');
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }

  const resolvedTierCached = roundRate(offTierCached !== null ? offTierCached : ltTierCached);
  const resolvedTierCw = offTierCw !== null
    ? roundRate(offTierCw)
    : baseCacheWrite === 0
      ? 0
      : undefined;

  return {
    ok: true,
    tier: {
      thresholdTokens,
      input: roundRate(tierIn),
      output: roundRate(tierOut),
      cached: resolvedTierCached,
      ...(resolvedTierCw !== undefined ? { cacheWrite: resolvedTierCw } : {}),
    },
  };
}

export function evaluateVerifiedPromoSchedule({ baseInput, baseOutput, baseCacheWrite, official, nowMs = Date.now() }) {
  const promoDate = normalizeIsoDateOnly(official?.promoValidUntil);
  if (!promoDate) {
    return { ok: false, reasons: [`含格式无效的促销截止日(${official?.promoValidUntil})需人工复核`] };
  }
  const validUntilIso = `${promoDate}T23:59:59Z`;
  if (Date.parse(validUntilIso) <= nowMs) {
    return { ok: false, reasons: [`促销截止日(${promoDate})已过期需人工复核`] };
  }
  if (official?.confidence !== 'high' || official?.promoEvidenceVerified !== true) {
    return { ok: false, reasons: [`含推广截止日(${promoDate})但缺少到期恢复标准价的原文核验`] };
  }
  const postIn = official.postPromoInputPer1M;
  const postOut = official.postPromoOutputPer1M;
  if (!Number.isFinite(postIn) || postIn <= 0 || !Number.isFinite(postOut) || postOut <= 0) {
    return { ok: false, reasons: [`含推广截止日(${promoDate})但缺少到期恢复标准价`] };
  }
  if (postIn > MAX_SAFE_USD_PER_M || postOut > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`促销到期恢复单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  if (
    Number.isFinite(baseInput) &&
    baseInput > 0 &&
    Number.isFinite(baseOutput) &&
    baseOutput > 0 &&
    (postIn < baseInput ||
      postOut < baseOutput ||
      postIn / baseInput > MAX_PROMO_POST_MULTIPLIER ||
      postOut / baseOutput > MAX_PROMO_POST_MULTIPLIER)
  ) {
    return { ok: false, reasons: ['促销到期恢复价与促销价比例不合理，需人工复核'] };
  }
  const postCached = official.postPromoCachedPer1M;
  if (!Number.isFinite(postCached) || postCached < 0 || postCached > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: ['促销到期恢复价缺少有效 cached 读缓存单价'] };
  }
  const postCwRaw = official.postPromoCacheWritePer1M;
  const hasPostCw = Number.isFinite(postCwRaw) && postCwRaw >= 0;
  if (baseCacheWrite !== undefined && baseCacheWrite > 0 && !hasPostCw) {
    return { ok: false, reasons: ['促销期已配置 cacheWrite 但到期恢复价缺少对应 cacheWrite'] };
  }
  if (hasPostCw && postCwRaw > MAX_SAFE_USD_PER_M) {
    return { ok: false, reasons: [`促销到期恢复 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`] };
  }
  const anyRateHigher =
    postIn > baseInput ||
    postOut > baseOutput ||
    (hasPostCw && postCwRaw > (baseCacheWrite ?? 0));
  if (!anyRateHigher) {
    return { ok: false, reasons: ['促销到期恢复价未高于促销期价格，需人工复核'] };
  }

  const postFromIso = nextDayStartIso(promoDate);
  const resolvedPostCw = hasPostCw
    ? postCwRaw > 0
      ? roundRate(postCwRaw)
      : baseCacheWrite !== undefined
        ? 0
        : undefined
    : undefined;

  return {
    ok: true,
    promo: {
      validUntilDate: promoDate,
      validUntilIso,
      postValidFromDate: postFromIso.slice(0, 10),
      postValidFromIso: postFromIso,
      postRates: {
        input: roundRate(postIn),
        output: roundRate(postOut),
        cached: roundRate(postCached),
        ...(resolvedPostCw !== undefined ? { cacheWrite: resolvedPostCw } : {}),
      },
    },
  };
}

export function evaluateNewModelStagingCandidate({ id, vendor = 'Upstream', url = '', official, litellm, openrouter = null, nowMs = Date.now() }) {
  const catalogKey = canonicalCatalogKeyForNewModel(id);
  const reasons = [];
  if (!official || official.confidence !== 'high') {
    reasons.push('官网未取得 high 置信度标准报价');
  }
  const baseRatesValid = Boolean(
    official &&
      Number.isFinite(official.inputPer1M) &&
      official.inputPer1M > 0 &&
      Number.isFinite(official.outputPer1M) &&
      official.outputPer1M > 0
  );
  if (!baseRatesValid) {
    reasons.push('官网缺少有效 input/output 单价');
  } else if (
    official.inputPer1M > MAX_SAFE_USD_PER_M ||
    official.outputPer1M > MAX_SAFE_USD_PER_M ||
    (Number.isFinite(official.cachedPer1M) && official.cachedPer1M > MAX_SAFE_USD_PER_M)
  ) {
    reasons.push(`提取单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
  }
  const officialSelfVerified = Boolean(official?.confidence === 'high' && official?.evidenceVerified === true);
  if (!litellm && !officialSelfVerified) {
    reasons.push('LiteLLM 尚无对应通道报价（且官网证据未通过原文核验）');
  } else if (
    litellm &&
    baseRatesValid &&
    (!ratesClose(official.inputPer1M, litellm.input) || !ratesClose(official.outputPer1M, litellm.output))
  ) {
    reasons.push(`官网($${official.inputPer1M}/$${official.outputPer1M})与LiteLLM($${litellm.input}/$${litellm.output})偏差>1%`);
  }

  const offCached = official && Number.isFinite(official.cachedPer1M) && official.cachedPer1M >= 0 ? official.cachedPer1M : null;
  const ltCached = litellm && Number.isFinite(litellm.cached) && litellm.cached >= 0 ? litellm.cached : null;
  if (offCached !== null && ltCached !== null && !ratesClose(offCached, ltCached)) {
    reasons.push(`官网cached($${offCached})与LiteLLM($${ltCached})偏差>1%`);
  } else if (offCached === null && ltCached === null) {
    reasons.push('官网与 LiteLLM 均缺少 cached 读缓存报价，拒绝静默置零');
  }

  const offCw = official && Number.isFinite(official.cacheWritePer1M) && official.cacheWritePer1M >= 0 ? official.cacheWritePer1M : null;
  const ltCw = litellm && Number.isFinite(litellm.cacheWrite) && litellm.cacheWrite >= 0 ? litellm.cacheWrite : null;
  if (offCw !== null) {
    if (offCw > MAX_SAFE_USD_PER_M) {
      reasons.push(`提取 cacheWrite 单价超过$${MAX_SAFE_USD_PER_M}/1M安全上限`);
    } else if (offCw > 0 && ((ltCw !== null && !ratesClose(offCw, ltCw)) || (ltCw === null && !officialSelfVerified))) {
      reasons.push('官网含未经 LiteLLM 一致确认的 cacheWrite（或延迟生效条款）');
    } else if (offCw === 0 && ltCw !== null && ltCw > 0) {
      reasons.push(`官网cacheWrite($0)与LiteLLM($${ltCw})偏差>1%`);
    }
  } else if (ltCw !== null && ltCw > 0) {
    reasons.push(`LiteLLM 含 cacheWrite($${ltCw}) 但官网未提取到对应报价，需人工复核`);
  }

  const baseIn = baseRatesValid ? roundRate(official.inputPer1M) : NaN;
  const baseOut = baseRatesValid ? roundRate(official.outputPer1M) : NaN;
  const cacheWriteVal = offCw !== null ? roundRate(offCw) : undefined;

  let verifiedContextTiers = null;
  let verifiedPromoSchedule = null;
  const hasTierFlag = Boolean(official?.hasContextTiers);
  const hasPromoFlag = Boolean(official?.promoValidUntil);
  if (hasTierFlag && hasPromoFlag) {
    reasons.push('同时含长上下文阶梯价与限时促销条款，需人工复核');
  } else if (hasTierFlag) {
    const tierRes = evaluateVerifiedContextTier({
      baseInput: baseIn,
      baseOutput: baseOut,
      baseCacheWrite: cacheWriteVal,
      official,
      litellm,
    });
    if (!tierRes.ok) {
      reasons.push(...tierRes.reasons);
    } else {
      verifiedContextTiers = [tierRes.tier];
    }
  } else if (hasPromoFlag) {
    const promoRes = evaluateVerifiedPromoSchedule({
      baseInput: baseIn,
      baseOutput: baseOut,
      baseCacheWrite: cacheWriteVal,
      official,
      nowMs,
    });
    if (!promoRes.ok) {
      reasons.push(...promoRes.reasons);
    } else {
      verifiedPromoSchedule = promoRes.promo;
    }
  }

  if (reasons.length > 0) {
    return { stageable: false, catalogKey, reasons };
  }

  const cachedVal = roundRate(offCached !== null ? offCached : ltCached);
  const rawCtx = official?.contextWindow ?? litellm?.contextWindow ?? openrouter?.contextWindow;
  const contextWindow =
    Number.isSafeInteger(Number(rawCtx)) && Number(rawCtx) >= 4_096 && Number(rawCtx) <= 10_000_000
      ? Number(rawCtx)
      : undefined;
  return {
    stageable: true,
    catalogKey,
    displayName: formatCanonicalModelDisplayName(catalogKey, official.officialModelName),
    vendor,
    url,
    aliases: buildAutoStagedAliases(catalogKey),
    ...(contextWindow ? { contextWindow } : {}),
    proposed: {
      input: baseIn,
      output: baseOut,
      cached: cachedVal,
      ...(cacheWriteVal !== undefined ? { cacheWrite: cacheWriteVal } : {}),
      ...(verifiedContextTiers ? { contextTiers: verifiedContextTiers } : {}),
      ...(verifiedPromoSchedule ? { promoSchedule: verifiedPromoSchedule } : {}),
    },
  };
}

function formatThresholdTag(thresholdTokens) {
  if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) return '';
  return thresholdTokens % 1000 === 0 ? `${thresholdTokens / 1000}k` : String(thresholdTokens);
}

export function applyStagedNewModels(catalog, stagedModels, nowMs = Date.now(), options = {}) {
  const { bumpVersion = true, promoteActiveKeys = null } = options;
  if (!Array.isArray(stagedModels) || stagedModels.length === 0) return false;
  const todayDate = new Date(nowMs).toISOString().slice(0, 10);
  catalog.names ??= {};
  catalog.capacities ??= {};
  catalog.prices ??= {};
  catalog.aliases ??= {};
  catalog.feedModels ??= [];

  let changed = false;
  for (const candidate of stagedModels) {
    const key = candidate.catalogKey;
    if (!key || Object.hasOwn(catalog.prices, key)) continue;
    const { platform, platformEn } = inferPlatformLabels(candidate.vendor, candidate.url);
    catalog.names[key] = candidate.displayName;
    if (!Object.hasOwn(catalog.capacities, key)) {
      // Strictly cap third-party 1M/2M API contextWindow values to the Antigravity host ceiling
      // (GPT/o-series: 128K; Gemini/Claude/other models: 200K) so auto-staged models never
      // inflate HUD context capacity beyond the IDE's real runtime threshold.
      const hostCeiling = /^(?:gpt-|o(?:[1-9]|[1-9]\d+)(?:$|[-_]))/i.test(key) ? 128_000 : 200_000;
      const candidateCtx = Number(candidate.contextWindow ?? candidate.proposed?.contextWindow);
      catalog.capacities[key] =
        Number.isSafeInteger(candidateCtx) && candidateCtx >= 4_096 && candidateCtx <= hostCeiling
          ? candidateCtx
          : hostCeiling;
    }

    const promo = candidate.proposed.promoSchedule;
    const contextTiers = Array.isArray(candidate.proposed.contextTiers) && candidate.proposed.contextTiers.length > 0
      ? candidate.proposed.contextTiers
      : null;

    if (promo) {
      const promoProv = {
        ...(candidate.url ? { sourceUrl: candidate.url } : {}),
        platform,
        platformEn,
        conditions: `推广期标准定价（优惠截至${promo.validUntilDate}）`,
        conditionsEn: `Promotional standard pricing (promotional through ${promo.validUntilDate})`,
        checkedAt: todayDate,
        validFrom: null,
        validUntil: promo.validUntilIso,
        verification: 'confirmed',
      };
      const postProv = {
        ...(candidate.url ? { sourceUrl: candidate.url } : {}),
        platform,
        platformEn,
        conditions: `标准全量定价（${promo.postValidFromDate}生效）`,
        conditionsEn: `Standard list pricing (effective ${promo.postValidFromDate})`,
        checkedAt: todayDate,
        validFrom: promo.postValidFromIso,
        validUntil: null,
        verification: 'confirmed',
      };
      catalog.prices[key] = {
        model: key,
        input: candidate.proposed.input,
        output: candidate.proposed.output,
        cached: candidate.proposed.cached,
        ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
        provenance: promoProv,
        intervals: [
          {
            model: key,
            validFrom: null,
            validUntil: promo.validUntilIso,
            input: candidate.proposed.input,
            output: candidate.proposed.output,
            cached: candidate.proposed.cached,
            ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
            provenance: { ...promoProv },
          },
          {
            model: key,
            validFrom: promo.postValidFromIso,
            validUntil: null,
            input: promo.postRates.input,
            output: promo.postRates.output,
            cached: promo.postRates.cached,
            ...(promo.postRates.cacheWrite !== undefined ? { cacheWrite: promo.postRates.cacheWrite } : {}),
            provenance: postProv,
          },
        ],
      };
    } else {
      const tierTag = contextTiers ? formatThresholdTag(contextTiers[0].thresholdTokens) : '';
      catalog.prices[key] = {
        model: key,
        input: candidate.proposed.input,
        output: candidate.proposed.output,
        cached: candidate.proposed.cached,
        ...(candidate.proposed.cacheWrite !== undefined ? { cacheWrite: candidate.proposed.cacheWrite } : {}),
        ...(contextTiers ? { contextTiers } : {}),
        provenance: {
          ...(candidate.url ? { sourceUrl: candidate.url } : {}),
          platform,
          platformEn,
          conditions: tierTag
            ? `标准全量定价（${todayDate}生效；含 >${tierTag} 长上下文阶梯价）`
            : `标准全量定价（${todayDate}生效）`,
          conditionsEn: tierTag
            ? `Standard list pricing (effective ${todayDate}; includes >${tierTag} context tier)`
            : `Standard list pricing (effective ${todayDate})`,
          checkedAt: todayDate,
          validFrom: null,
          validUntil: null,
          verification: 'confirmed',
        },
      };
    }
    for (const [aliasKey, target] of Object.entries(candidate.aliases ?? {})) {
      if (!Object.hasOwn(catalog.aliases, aliasKey)) {
        catalog.aliases[aliasKey] = target;
      }
    }
    if (!catalog.feedModels.includes(key)) {
      catalog.feedModels.push(key);
    }
    if (promoteActiveKeys?.has(key) && Array.isArray(catalog.activeModels) && !catalog.activeModels.includes(key)) {
      catalog.activeModels.push(key);
    }
    changed = true;
  }

  if (changed && bumpVersion) {
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  return changed;
}

/**
 * 依据 Antigravity 官方 models.md 消费级在售表（Free/Pro/Ultra 任一列为 ✅）同步 catalog.activeModels：
 * - 移出已下架或转入仅 Enterprise 的旧模型（绝不删除 catalog.prices / feedModels，保障历史账本核算）；
 * - 提升已在 feedModels 中有官方定价且恢复消费级在售的模型。
 * 为防官网表格解析异常误清空 activeModels，要求 consumerKeys 不少于 2 项且同步后列表不少于 2 项。
 */
export function syncActiveModelsWithHostCatalog(catalog, antigravityHost, options = {}) {
  const { mutate = true } = options;
  if (
    !catalog ||
    !Array.isArray(catalog.activeModels) ||
    !catalog.prices ||
    typeof catalog.prices !== 'object' ||
    !antigravityHost ||
    !(antigravityHost.consumerKeys instanceof Set) ||
    antigravityHost.consumerKeys.size < 2
  ) {
    return { changed: false, added: [], removed: [] };
  }

  const consumerKeys = antigravityHost.consumerKeys;
  const feedSet = new Set(Array.isArray(catalog.feedModels) ? catalog.feedModels : []);
  const currentActive = catalog.activeModels;
  const retained = [];
  const removed = [];
  for (const key of currentActive) {
    if (consumerKeys.has(key)) {
      retained.push(key);
    } else {
      removed.push(key);
    }
  }

  const retainedSet = new Set(retained);
  const added = [];
  for (const key of consumerKeys) {
    if (retainedSet.has(key)) continue;
    if (!Object.hasOwn(catalog.prices, key)) continue;
    if (feedSet.size > 0 && !feedSet.has(key)) continue;
    retained.push(key);
    retainedSet.add(key);
    added.push(key);
  }

  if ((added.length === 0 && removed.length === 0) || retained.length < 2) {
    return { changed: false, added: [], removed: [] };
  }

  if (mutate) {
    catalog.activeModels = retained;
  }
  return { changed: true, added, removed };
}

/**
 * 以不篡改历史的方式安全增量更新 catalog.prices[key] 与顶层版本元数据。
 */
export function applyVerifiedPriceUpdate(catalog, key, proposed, nowMs = Date.now(), options = {}) {
  const { bumpVersion = true } = options;
  const entry = catalog.prices?.[key];
  if (!entry || Array.isArray(entry)) {
    throw new Error(`无法更新非标准对象条目: ${key}`);
  }

  const todayDate = new Date(nowMs).toISOString().slice(0, 10);
  const todayStartIso = `${todayDate}T00:00:00Z`;
  const yesterdayEndIso = new Date(Date.parse(todayStartIso) - 1000).toISOString().replace('.000Z', 'Z');
  const currentActive = resolveCurrentRate(entry, nowMs);
  const baseProv = currentActive?.provenance ?? entry.provenance ?? {};

  const tierTag = Array.isArray(proposed.contextTiers) && proposed.contextTiers.length > 0
    ? formatThresholdTag(proposed.contextTiers[0].thresholdTokens)
    : null;
  const cwTag = Number.isFinite(proposed.cacheWrite) && proposed.cacheWrite > 0 ? `$${proposed.cacheWrite}` : null;
  const extraPartsZh = [
    ...(tierTag ? [`含 >${tierTag} 长上下文阶梯价`] : []),
    ...(cwTag ? [`含缓存写入 ${cwTag}`] : []),
  ];
  const extraPartsEn = [
    ...(tierTag ? [`includes >${tierTag} context tier`] : []),
    ...(cwTag ? [`includes cache write ${cwTag}`] : []),
  ];
  const newProv = {
    ...(baseProv.sourceUrl ? { sourceUrl: baseProv.sourceUrl } : {}),
    ...(baseProv.platform ? { platform: baseProv.platform } : {}),
    ...(baseProv.platformEn ? { platformEn: baseProv.platformEn } : {}),
    conditions: extraPartsZh.length > 0
      ? `标准全量定价（${todayDate}生效；${extraPartsZh.join('；')}）`
      : `标准全量定价（${todayDate}生效）`,
    conditionsEn: extraPartsEn.length > 0
      ? `Standard list pricing (effective ${todayDate}; ${extraPartsEn.join('; ')})`
      : `Standard list pricing (effective ${todayDate})`,
    checkedAt: todayDate,
    validFrom: todayStartIso,
    validUntil: null,
    verification: 'confirmed',
  };

  const todayStartMs = Date.parse(todayStartIso);
  if (!Array.isArray(entry.intervals) || entry.intervals.length === 0) {
    const baseFromMs = baseProv.validFrom ? Date.parse(baseProv.validFrom) : NaN;
    const isSameDayOrLaterBase =
      Number.isFinite(baseFromMs) && Number.isFinite(todayStartMs) && baseFromMs >= todayStartMs;
    if (isSameDayOrLaterBase) {
      entry.intervals = [
        {
          model: key,
          validFrom: baseProv.validFrom,
          validUntil: null,
          input: proposed.input,
          output: proposed.output,
          cached: proposed.cached,
          ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
          ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
          provenance: { ...newProv, validFrom: baseProv.validFrom },
        },
      ];
    } else {
      const oldProv = {
        ...baseProv,
        validUntil: yesterdayEndIso,
      };
      entry.intervals = [
        {
          model: key,
          validFrom: baseProv.validFrom ?? null,
          validUntil: yesterdayEndIso,
          input: entry.input,
          output: entry.output,
          cached: entry.cached,
          ...(entry.cacheWrite !== undefined ? { cacheWrite: entry.cacheWrite } : {}),
          ...(Array.isArray(entry.contextTiers) ? { contextTiers: entry.contextTiers } : {}),
          provenance: oldProv,
        },
        {
          model: key,
          validFrom: todayStartIso,
          validUntil: null,
          input: proposed.input,
          output: proposed.output,
          cached: proposed.cached,
          ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
          ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
          provenance: { ...newProv },
        },
      ];
    }
  } else {
    const matchedIv = findActiveIntervalWithGapTolerance(entry.intervals, nowMs);
    const activeIdx = matchedIv ? entry.intervals.indexOf(matchedIv) : -1;
    const targetIdx = activeIdx >= 0 ? activeIdx : entry.intervals.length - 1;
    const activeIv = entry.intervals[targetIdx];
    const activeFromMs = activeIv?.validFrom ? Date.parse(activeIv.validFrom) : NaN;
    const isSameDayOrLaterActive =
      Number.isFinite(activeFromMs) && Number.isFinite(todayStartMs) && activeFromMs >= todayStartMs;

    if (isSameDayOrLaterActive) {
      activeIv.input = proposed.input;
      activeIv.output = proposed.output;
      activeIv.cached = proposed.cached;
      activeIv.validUntil = null;
      if (proposed.cacheWrite !== undefined) activeIv.cacheWrite = proposed.cacheWrite;
      if (Array.isArray(proposed.contextTiers)) activeIv.contextTiers = proposed.contextTiers;
      activeIv.provenance = { ...newProv, validFrom: activeIv.validFrom, validUntil: null };
    } else {
      activeIv.validUntil = yesterdayEndIso;
      activeIv.provenance = { ...(activeIv.provenance ?? baseProv), validUntil: yesterdayEndIso };
      entry.intervals.push({
        model: key,
        validFrom: todayStartIso,
        validUntil: null,
        input: proposed.input,
        output: proposed.output,
        cached: proposed.cached,
        ...(proposed.cacheWrite !== undefined ? { cacheWrite: proposed.cacheWrite } : {}),
        ...(Array.isArray(proposed.contextTiers) ? { contextTiers: proposed.contextTiers } : {}),
        provenance: { ...newProv },
      });
    }
  }

  // 同步顶层当前有效基准字段（供直接读取 DEFAULT_API_PRICES[key] 顶层属性的模块与测试使用）
  entry.input = proposed.input;
  entry.output = proposed.output;
  entry.cached = proposed.cached;
  if (proposed.cacheWrite !== undefined) entry.cacheWrite = proposed.cacheWrite;
  if (Array.isArray(proposed.contextTiers)) entry.contextTiers = proposed.contextTiers;
  entry.provenance = { ...newProv };

  if (bumpVersion) {
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}

export function stripVolatileSummaryLines(markdown) {
  return String(markdown ?? '')
    .replace(/^(- \*\*Gemini Flash Extraction\*\*: enabled \(`[^`]+`).*\)$/gm, '$1)')
    .replace(/(\|\s*Parsed \(\d+ models), cached(\)\s*\|)/g, '$1$2')
    .trimEnd();
}

export function buildExtractionCacheKey({ url, model, targetModels, cleanText }) {
  const payload = JSON.stringify({
    v: EXTRACTION_CACHE_VERSION,
    url: String(url ?? ''),
    model: String(model ?? ''),
    targets: (targetModels ?? []).map((m) => `${m.key}:${m.displayName}`).sort(),
    cleanText: String(cleanText ?? ''),
  });
  return createHash('sha256').update(payload).digest('hex');
}

function isExtractionCacheEntryReusable(entry, { catalog, targetModels, nowMs }) {
  if (!entry || typeof entry !== 'object') return false;
  if (!entry.extracted || entry.extracted.pageParsedOk !== true || !Array.isArray(entry.extracted.models)) {
    return false;
  }
  const cachedAtMs = Number(entry.cachedAtMs);
  if (!Number.isFinite(cachedAtMs) || nowMs < cachedAtMs || nowMs - cachedAtMs >= EXTRACTION_CACHE_TTL_MS) {
    return false;
  }
  for (const m of entry.extracted.models) {
    const promoDate = normalizeIsoDateOnly(m?.promoValidUntil);
    if (!promoDate) continue;
    const promoEndMs = Date.parse(`${promoDate}T23:59:59Z`);
    if (Number.isFinite(promoEndMs) && promoEndMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS) {
      return false;
    }
  }
  for (const target of targetModels ?? []) {
    const priceEntry = catalog?.prices?.[target.key];
    const intervals = Array.isArray(priceEntry) ? priceEntry : (Array.isArray(priceEntry?.intervals) ? priceEntry.intervals : []);
    for (const iv of intervals) {
      const fromMs = iv?.validFrom ? Date.parse(iv.validFrom) : NaN;
      if (Number.isFinite(fromMs) && fromMs > cachedAtMs && fromMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS) {
        return false;
      }
      const untilMs = iv?.validUntil ? Date.parse(iv.validUntil) : NaN;
      if (Number.isFinite(untilMs) && untilMs >= cachedAtMs - 86_400_000 && untilMs <= nowMs + EXTRACTION_CACHE_PROMO_MARGIN_MS) {
        return false;
      }
    }
  }
  return true;
}

async function loadExtractionCache(cachePath) {
  if (!cachePath) return { schema: EXTRACTION_CACHE_VERSION, entries: {} };
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (parsed && parsed.schema === EXTRACTION_CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // 缓存缺失或损坏时安全回退为空缓存
  }
  return { schema: EXTRACTION_CACHE_VERSION, entries: {} };
}

async function saveExtractionCache(cachePath, cache, nowMs) {
  if (!cachePath || !cache?.entries) return;
  const pruned = {};
  const maxAgeMs = EXTRACTION_CACHE_TTL_MS * 2;
  for (const [k, v] of Object.entries(cache.entries)) {
    const ts = Number(v?.cachedAtMs);
    if (Number.isFinite(ts) && nowMs - ts <= maxAgeMs) {
      pruned[k] = v;
    }
  }
  await mkdir(dirname(String(cachePath)), { recursive: true });
  await writeFile(cachePath, JSON.stringify({ schema: EXTRACTION_CACHE_VERSION, entries: pruned }, null, 2) + '\n', 'utf8');
}

function collectExpiringIntervals(catalog, nowMs = Date.now()) {
  const expiring = [];
  const seen = new Set();
  const activeSet = new Set(catalog.activeModels ?? []);
  for (const [key, entry] of Object.entries(catalog.prices ?? {})) {
    const isActive = activeSet.has(key);
    if (!isActive && !isTrackedCanonicalModel(key, catalog)) continue;
    const intervals = Array.isArray(entry) ? entry : (Array.isArray(entry?.intervals) ? entry.intervals : null);
    const items = Array.isArray(entry) ? entry : [entry, ...(entry.intervals ?? [])];
    for (const item of items) {
      const validUntil = item?.validUntil ?? item?.provenance?.validUntil;
      if (!validUntil) continue;
      const untilMs = Date.parse(validUntil);
      if (!Number.isFinite(untilMs)) continue;
      if (!isActive && nowMs - untilMs > RETIRED_EXPIRY_CUTOFF_MS) continue;
      const hasSuccessor =
        Array.isArray(intervals) &&
        intervals.some((iv) => {
          if (!iv || iv === item || !iv.validFrom) return false;
          const fromMs = Date.parse(iv.validFrom);
          return Number.isFinite(fromMs) && fromMs >= untilMs - 1000 && fromMs <= untilMs + 1000;
        });
      if (!hasSuccessor && untilMs - nowMs <= WARN_HORIZON_MS) {
        const dedupKey = `${key}\0${validUntil}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        expiring.push({ key, validUntil });
      }
    }
  }
  return expiring;
}

function formatPriceTuple(rate) {
  if (!rate) return '—';
  const inVal = rate.input ?? rate.inputPer1M;
  const outVal = rate.output ?? rate.outputPer1M;
  const cachedVal = rate.cached ?? rate.cachedPer1M;
  const cwVal = rate.cacheWrite ?? rate.cacheWritePer1M;
  const parts = [`$${inVal} / $${outVal}`];
  if (Number.isFinite(cachedVal)) parts.push(`c:$${cachedVal}`);
  if (Number.isFinite(cwVal) && cwVal > 0) parts.push(`cw:$${cwVal}`);
  return parts.join(' ');
}

export async function runAutoUpdatePricing(options = {}) {
  const writeMode = Boolean(options.write);
  const nowMs = options.nowMs ?? Date.now();
  const catalogPath = options.catalogPath ?? DEFAULT_CATALOG_PATH;
  const feedPath = options.feedPath ?? DEFAULT_FEED_PATH;
  const reportPath = options.reportPath ?? DEFAULT_REPORT_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;
  const geminiApiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '';
  const geminiModel = options.geminiModel ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
  const filterByAntigravityHost = Boolean(options.filterByAntigravityHost);
  const antigravityModelsUrl = options.antigravityModelsUrl ?? ANTIGRAVITY_MODELS_MD_URL;
  const antigravityEnterpriseUrl = options.antigravityEnterpriseUrl ?? ANTIGRAVITY_ENTERPRISE_MD_URL;
  const cachePath = options.cachePath ?? process.env.PRICING_EXTRACT_CACHE_PATH ?? '';
  const bypassCache = Boolean(options.bypassCache);
  const fetchRetries = Number.isInteger(options.fetchRetries) ? options.fetchRetries : 1;
  const fetchRetryDelayMs = Number.isFinite(options.fetchRetryDelayMs) ? options.fetchRetryDelayMs : 250;

  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const trackedKeys = Object.keys(catalog.prices ?? {}).filter((k) => isTrackedCanonicalModel(k, catalog));
  const extractionCache = cachePath ? await loadExtractionCache(cachePath) : null;
  let extractionCacheDirty = false;

  const probeRows = [];
  const pageAlerts = [];
  const advisoryAlerts = [];

  // 1. 收集去重官方 sourceUrl 及对应需要追踪的模型
  const sourceTargets = new Map();
  const trackedOwnerUrlByKey = new Map();
  for (const key of trackedKeys) {
    const current = resolveCurrentRate(catalog.prices[key], nowMs);
    const url = current?.provenance?.sourceUrl ?? catalog.prices[key]?.provenance?.sourceUrl;
    if (typeof url !== 'string' || !url.startsWith('https://')) continue;
    if (!sourceTargets.has(url)) sourceTargets.set(url, []);
    sourceTargets.get(url).push({ key, displayName: catalog.names?.[key] ?? key });
    trackedOwnerUrlByKey.set(key, url);
  }

  const sanitizeSingleLine = (raw, maxLen = 64) =>
    String(raw ?? '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, maxLen);

  // 2. 并行拉取 Antigravity 宿主目录、官网定价页、LiteLLM 与 OpenRouter（Gemini 推理后续串行，避免并发大输入触发 503 限流）
  const hostTask = (async () => {
    const hostProbeRows = [];
    const hostPageAlerts = [];
    let parsedHostOut = null;
    if (!filterByAntigravityHost) {
      return { antigravityHost: null, probeRows: hostProbeRows, pageAlerts: hostPageAlerts };
    }
    try {
      const [modelsResult, enterpriseResult] = await Promise.allSettled([
        fetchWithRetry(
          fetchImpl,
          antigravityModelsUrl,
          {
            headers: { 'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)' },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 }
        ),
        fetchWithRetry(
          fetchImpl,
          antigravityEnterpriseUrl,
          {
            headers: { 'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)' },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 15_000 }
        ),
      ]);

      let modelsMd = '';
      let modelsOk = false;
      let modelsStatus = 200;
      if (modelsResult.status === 'rejected') {
        const reason = modelsResult.reason?.message ?? String(modelsResult.reason);
        hostPageAlerts.push(`[Antigravity Docs] ${reason}: ${antigravityModelsUrl}`);
        hostProbeRows.push(`| Antigravity | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityModelsUrl} |`);
      } else {
        const modelsRes = modelsResult.value;
        modelsStatus = modelsRes.status;
        if (!modelsRes.ok) {
          hostPageAlerts.push(`[Antigravity Docs] http_${modelsRes.status}: ${antigravityModelsUrl}`);
          hostProbeRows.push(`| Antigravity | \`${modelsRes.status}\` | http_${modelsRes.status} | ${antigravityModelsUrl} |`);
        } else {
          modelsMd = await modelsRes.text();
          modelsOk = true;
        }
      }

      let enterpriseMd = '';
      if (enterpriseResult.status === 'rejected') {
        const reason = enterpriseResult.reason?.message ?? String(enterpriseResult.reason);
        hostPageAlerts.push(`[Antigravity Enterprise Docs] ${reason}: ${antigravityEnterpriseUrl}`);
        hostProbeRows.push(`| Antigravity Enterprise | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityEnterpriseUrl} |`);
      } else {
        const enterpriseRes = enterpriseResult.value;
        if (!enterpriseRes.ok) {
          hostPageAlerts.push(`[Antigravity Enterprise Docs] http_${enterpriseRes.status}: ${antigravityEnterpriseUrl}`);
          hostProbeRows.push(`| Antigravity Enterprise | \`${enterpriseRes.status}\` | http_${enterpriseRes.status} | ${antigravityEnterpriseUrl} |`);
        } else {
          enterpriseMd = await enterpriseRes.text();
          hostProbeRows.push(`| Antigravity Enterprise | \`${enterpriseRes.status}\` | Loaded | ${antigravityEnterpriseUrl} |`);
        }
      }

      if (modelsOk) {
        const parsedHost = parseAntigravityHostModels(modelsMd, enterpriseMd);
        if (!parsedHost || parsedHost.models.size === 0) {
          hostPageAlerts.push(`[Antigravity Docs] host_table_empty: ${antigravityModelsUrl}`);
          hostProbeRows.push(`| Antigravity | \`${modelsStatus}\` | host_table_empty | ${antigravityModelsUrl} |`);
        } else if (parsedHost.malformedKeys.length > 0) {
          hostPageAlerts.push(
            `[Antigravity Docs] host_table_malformed_keys (${parsedHost.malformedKeys.slice(0, 3).join(', ')}): ${antigravityModelsUrl}`
          );
          hostProbeRows.push(
            `| Antigravity | \`${modelsStatus}\` | host_table_malformed (${parsedHost.malformedKeys.length}) | ${antigravityModelsUrl} |`
          );
        } else {
          parsedHostOut = parsedHost;
          hostProbeRows.push(`| Antigravity | \`${modelsStatus}\` | Host Catalog (${parsedHost.models.size} models) | ${antigravityModelsUrl} |`);
        }
      }
    } catch (err) {
      const reason = err?.message ?? String(err);
      hostPageAlerts.push(`[Antigravity Docs] ${reason}: ${antigravityModelsUrl}`);
      hostProbeRows.push(`| Antigravity | \`ERR\` | ${reason.slice(0, 48)} | ${antigravityModelsUrl} |`);
    }
    return { antigravityHost: parsedHostOut, probeRows: hostProbeRows, pageAlerts: hostPageAlerts };
  })();

  const vendorTasks = Promise.all(
    [...sourceTargets.entries()].map(async ([url, targetModels]) => {
      const rule = VENDOR_CONTENT_ANCHORS.find((r) => r.match.test(url));
      const vendor = rule?.vendor ?? 'Upstream';
      try {
        let fetchUrl = url;
        let res = await fetchWithRetry(
          fetchImpl,
          fetchUrl,
          {
            method: 'GET',
            redirect: 'follow',
            headers: {
              'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)',
              Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            },
          },
          { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 }
        );
        let html = res.ok ? await res.text() : '';
        let cleanText = res.ok ? extractCleanPricingText(html) : '';
        let blockReason = res.ok ? detectBlockedOrEmptyPage(html, cleanText, rule) : `http_${res.status}`;

        if (blockReason === 'empty_or_csr_shell' || blockReason === 'anchor_missing') {
          const mdUrl = buildMarkdownFallbackUrl(res.url || url);
          if (mdUrl) {
            try {
              const mdRes = await fetchWithRetry(
                fetchImpl,
                mdUrl,
                {
                  method: 'GET',
                  redirect: 'follow',
                  headers: {
                    'User-Agent': 'GravityBox-PricingWatch/1.4 (+https://github.com/Enzoo404/gravitybox)',
                    Accept: 'text/markdown,text/plain;q=0.9,*/*;q=0.8',
                  },
                },
                { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 20_000 }
              );
              if (mdRes.ok) {
                const mdText = await mdRes.text();
                const mdCleanText = extractCleanPricingText(mdText);
                const mdBlockReason = detectBlockedOrEmptyPage(mdText, mdCleanText, rule);
                if (!mdBlockReason) {
                  fetchUrl = mdUrl;
                  res = mdRes;
                  html = mdText;
                  cleanText = mdCleanText;
                  blockReason = null;
                }
              }
            } catch {
              // Markdown 回退失败时保留原始 blockReason 告警，不掩盖上游页面状态
            }
          }
        }

        if (blockReason) {
          return {
            url,
            vendor,
            targetModels,
            alert: `[${vendor}] ${blockReason}: ${fetchUrl}`,
            probeRow: `| ${vendor} | \`${res.status}\` | ${blockReason} | ${fetchUrl} |`,
          };
        }

        if (!geminiApiKey) {
          return {
            url,
            vendor,
            targetModels,
            probeRow: `| ${vendor} | \`${res.status}\` | Anchored (No Gemini Key) | ${fetchUrl} |`,
          };
        }

        const cacheKey = extractionCache
          ? buildExtractionCacheKey({ url: fetchUrl, model: geminiModel, targetModels, cleanText })
          : '';
        const cachedEntry = cacheKey && !bypassCache ? extractionCache.entries[cacheKey] : null;
        if (cachedEntry && isExtractionCacheEntryReusable(cachedEntry, { catalog, targetModels, nowMs })) {
          return {
            url,
            fetchUrl,
            vendor,
            targetModels,
            cleanText,
            extracted: cachedEntry.extracted,
            cacheHit: true,
            probeRow: `| ${vendor} | \`${res.status}\` | Parsed (${cachedEntry.extracted.models.length} models, cached) | ${fetchUrl} |`,
          };
        }

        return {
          url,
          fetchUrl,
          status: res.status,
          vendor,
          targetModels,
          cleanText,
          cacheKey,
          needsGemini: true,
        };
      } catch (err) {
        const reason = sanitizeSingleLine(err?.message ?? String(err), 160);
        return {
          url,
          vendor,
          targetModels,
          alert: `[${vendor}] ${reason}: ${url}`,
          probeRow: `| ${vendor} | \`ERR\` | ${sanitizeSingleLine(reason, 64)} | ${url} |`,
        };
      }
    })
  );

  const litellmTask = (async () => {
    try {
      const res = await fetchWithRetry(
        fetchImpl,
        LITELLM_URL,
        {},
        { retries: fetchRetries, baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 }
      );
      if (res.ok) return { map: parseLiteLlmRates(await res.json()), alert: null };
      return { map: new Map(), alert: `[LiteLLM] http_${res.status}: ${LITELLM_URL}` };
    } catch (err) {
      return { map: new Map(), alert: `[LiteLLM] unreachable: ${err?.message ?? err}` };
    }
  })();

  const openrouterTask = (async () => {
    try {
      const res = await fetchWithRetry(
        fetchImpl,
        OPENROUTER_URL,
        {},
        { retries: Math.min(1, fetchRetries), baseDelayMs: fetchRetryDelayMs, timeoutMs: 12_000 }
      );
      if (res.ok) return { map: parseOpenRouterRates(await res.json()), alert: null };
      return { map: new Map(), alert: `[OpenRouter] http_${res.status}: ${OPENROUTER_URL}` };
    } catch (err) {
      return { map: new Map(), alert: `[OpenRouter] unreachable: ${err?.message ?? err}` };
    }
  })();

  const [hostOut, fetchedVendorResults, litellmOut, openrouterOut] = await Promise.all([
    hostTask,
    vendorTasks,
    litellmTask,
    openrouterTask,
  ]);

  // 仅对未命中缓存的官网页串行调用 Gemini 提取，避开突发并发大输入触发 503 限流
  const vendorResults = [];
  for (const item of fetchedVendorResults) {
    if (!item.needsGemini) {
      vendorResults.push(item);
      continue;
    }
    try {
      const extracted = await extractPricesWithGemini({
        url: item.fetchUrl,
        vendor: item.vendor,
        cleanText: item.cleanText,
        targetModels: item.targetModels,
        apiKey: geminiApiKey,
        model: geminiModel,
        fetchImpl,
        nowMs,
        retryBaseDelayMs: fetchRetryDelayMs === 0 ? 0 : 2000,
      });

      if (!extracted.pageParsedOk) {
        vendorResults.push({
          ...item,
          usageMetadata: extracted.__usageMetadata ?? null,
          calledGemini: true,
          alert: `[${item.vendor}] gemini_parse_unconfirmed: ${item.fetchUrl}`,
          probeRow: `| ${item.vendor} | \`${item.status}\` | Parse Low Confidence | ${item.fetchUrl} |`,
        });
        continue;
      }

      if (extractionCache && item.cacheKey) {
        extractionCache.entries[item.cacheKey] = {
          url: item.fetchUrl,
          model: geminiModel,
          cachedAtMs: nowMs,
          extracted: { pageParsedOk: true, notes: extracted.notes ?? '', models: extracted.models },
        };
        extractionCacheDirty = true;
      }

      vendorResults.push({
        ...item,
        extracted,
        usageMetadata: extracted.__usageMetadata ?? null,
        calledGemini: true,
        probeRow: `| ${item.vendor} | \`${item.status}\` | Parsed (${extracted.models.length} models) | ${item.fetchUrl} |`,
      });
    } catch (err) {
      const reason = sanitizeSingleLine(err?.message ?? String(err), 160);
      vendorResults.push({
        ...item,
        alert: `[${item.vendor}] ${reason}: ${item.fetchUrl}`,
        probeRow: `| ${item.vendor} | \`ERR\` | ${sanitizeSingleLine(reason, 64)} | ${item.fetchUrl} |`,
      });
    }
  }

  const antigravityHost = hostOut.antigravityHost;
  probeRows.push(...hostOut.probeRows);
  pageAlerts.push(...hostOut.pageAlerts);

  const officialByKey = new Map();
  const officialOwnedKeys = new Set();
  const discoveredOfficialNewModels = [];
  const filteredNonHostModels = [];
  const seenNewModels = new Set();
  const geminiUsage = {
    model: geminiModel,
    calls: 0,
    cacheHits: 0,
    hasUsage: false,
    promptTokens: 0,
    thoughtsTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const knownAliasSet = new Set(
    [
      ...Object.keys(catalog.prices ?? {}).map((k) => normalizeUpstreamModelKey(k)),
      ...Object.keys(catalog.aliases ?? {}).map((k) => normalizeUpstreamModelKey(k)),
      ...Object.values(catalog.names ?? {}).map((v) => normalizeUpstreamModelKey(v)),
      ...Object.values(CATALOG_TO_UPSTREAM_ALIASES).flatMap((arr) =>
        arr.map((alias) => normalizeUpstreamModelKey(alias))
      ),
    ].filter(Boolean)
  );
  for (const existing of [...knownAliasSet]) {
    for (const v of expandCanonicalVariants(existing)) {
      knownAliasSet.add(v);
    }
  }

  for (const vr of vendorResults) {
    if (vr.probeRow) probeRows.push(vr.probeRow);
    if (vr.alert) pageAlerts.push(vr.alert);
    if (vr.cacheHit) geminiUsage.cacheHits++;
    if (vr.calledGemini) {
      geminiUsage.calls++;
      if (vr.usageMetadata) {
        if (vr.usageMetadata.model) geminiUsage.model = vr.usageMetadata.model;
        if (vr.usageMetadata.hasTokens !== false) {
          geminiUsage.hasUsage = true;
          geminiUsage.promptTokens += vr.usageMetadata.promptTokenCount;
          geminiUsage.thoughtsTokens += vr.usageMetadata.thoughtsTokenCount;
          geminiUsage.outputTokens += vr.usageMetadata.candidatesTokenCount;
          geminiUsage.totalTokens += vr.usageMetadata.totalTokenCount;
        }
      }
    }
    if (!vr.extracted || !Array.isArray(vr.extracted.models)) continue;

    const targetKeySet = new Set(vr.targetModels.map((m) => m.key));
    for (const item of vr.extracted.models) {
      const enrichedItem = {
        ...item,
        evidenceVerified: verifyOfficialEvidence(vr.cleanText, item),
        ...(item.hasContextTiers ? { tierEvidenceVerified: verifyOfficialTierEvidence(vr.cleanText, item) } : {}),
        ...(item.promoValidUntil ? { promoEvidenceVerified: verifyOfficialPromoEvidence(vr.cleanText, item) } : {}),
      };
      const normName = normalizeUpstreamModelKey(enrichedItem.officialModelName);
      const normVariants = new Set(expandCanonicalVariants(normName));
      const ownedKey =
        (enrichedItem.catalogKey && targetKeySet.has(enrichedItem.catalogKey) ? enrichedItem.catalogKey : null) ??
        vr.targetModels.find((m) => {
          const candidateKeys = [m.key, m.displayName, ...(CATALOG_TO_UPSTREAM_ALIASES[m.key] ?? [])];
          return candidateKeys.some((cand) => {
            const candNorm = normalizeUpstreamModelKey(cand);
            return Boolean(candNorm) && normVariants.has(candNorm);
          });
        })?.key ??
        null;
      const fallbackCatalogKey =
        !ownedKey && enrichedItem.catalogKey && catalog.prices?.[enrichedItem.catalogKey]
          ? enrichedItem.catalogKey
          : null;
      const _matchedKey = ownedKey ?? fallbackCatalogKey;

      const canonicalNewKey = canonicalCatalogKeyForNewModel(normName) || normName;
      if (ownedKey) {
        if (!officialByKey.has(ownedKey) || !officialOwnedKeys.has(ownedKey) || enrichedItem.catalogKey === ownedKey) {
          officialByKey.set(ownedKey, enrichedItem);
          officialOwnedKeys.add(ownedKey);
        }
      } else if (fallbackCatalogKey) {
        // 严禁非归属页覆盖已有归属页提取的报价，仅当目标模型无明确归属页且尚未命中时兜底
        if (!officialByKey.has(fallbackCatalogKey) && !trackedOwnerUrlByKey.has(fallbackCatalogKey)) {
          officialByKey.set(fallbackCatalogKey, enrichedItem);
        }
      } else if (
        normName &&
        MODERN_RADAR_MODEL_RE.test(normName) &&
        !IGNORED_RADAR_SUFFIX_RE.test(normName) &&
        ![...normVariants].some((v) => knownAliasSet.has(v)) &&
        !seenNewModels.has(canonicalNewKey)
      ) {
        seenNewModels.add(canonicalNewKey);
        if (filterByAntigravityHost) {
          if (!antigravityHost) {
            continue;
          }
          const inHost = [...normVariants].some((v) => antigravityHost.keys.has(v));
          if (!inHost) {
            filteredNonHostModels.push(normName);
            continue;
          }
        }
        discoveredOfficialNewModels.push({ vendor: vr.vendor, url: vr.url, item: enrichedItem });
      }
    }
  }

  if (extractionCache && extractionCacheDirty) {
    await saveExtractionCache(cachePath, extractionCache, nowMs).catch(() => {});
  }

  const litellmMap = litellmOut.map;
  if (litellmOut.alert) pageAlerts.push(litellmOut.alert);

  // OpenRouter 仅作四源对比矩阵展示参考，不参与共识门禁；不可达时降级为非阻塞提示
  const openrouterMap = openrouterOut.map;
  if (openrouterOut.alert) advisoryAlerts.push(openrouterOut.alert);

  // 4. 共识门禁逐一评估
  const greenUpdates = [];
  const yellowItems = [];
  for (const key of trackedKeys) {
    const evaluation = evaluateModelConsensus({
      key,
      localEntry: catalog.prices[key],
      official: officialByKey.get(key) ?? null,
      litellm: lookupUpstreamForCatalogKey(key, litellmMap),
      openrouter: lookupUpstreamForCatalogKey(key, openrouterMap),
      nowMs,
    });
    if (evaluation.status === 'green') greenUpdates.push(evaluation);
    else if (evaluation.status === 'yellow') yellowItems.push(evaluation);
  }

  // 新模型雷达（启用宿主白名单过滤时仅追踪 Antigravity 官方文档已接入的现代模型，忽略纯外部模型）
  const newModelsRadar = [];
  const stagedNewModels = [];
  for (const entry of discoveredOfficialNewModels) {
    const id = normalizeUpstreamModelKey(entry.item.officialModelName);
    const litellm = lookupUpstreamByNormalizedId(id, litellmMap);
    const openrouter = lookupUpstreamByNormalizedId(id, openrouterMap);
    const staging = evaluateNewModelStagingCandidate({
      id,
      vendor: entry.vendor,
      url: entry.url,
      official: entry.item,
      litellm,
      openrouter,
      nowMs,
    });
    if (staging.stageable) {
      stagedNewModels.push(staging);
    }
    if (filterByAntigravityHost && staging.stageable) {
      continue;
    }
    newModelsRadar.push({
      model: id,
      vendor: entry.vendor,
      url: entry.url,
      official: entry.item,
      litellm,
      openrouter,
      consensusReady: staging.stageable,
      stagedCatalogKey: staging.catalogKey,
      note: staging.stageable
        ? `双源共识通过：已自动预入库 \`${staging.catalogKey}\`（含衍生别名）供 PR 审阅合入；请确认是否纳入 activeModels`
        : `官网发现未入库现代模型（${staging.reasons.join('；')}）`,
    });
  }

  // Antigravity 消费级宿主模型反向对账：若官网 models.md 已上线但厂商定价页未提取到，主动推送黄灯告警
  if (filterByAntigravityHost && antigravityHost) {
    const discoveredKeySet = new Set();
    for (const entry of discoveredOfficialNewModels) {
      const norm = normalizeUpstreamModelKey(entry.item.officialModelName);
      if (!norm) continue;
      const canonical = canonicalCatalogKeyForNewModel(norm);
      for (const variant of [norm, canonical, ...expandCanonicalVariants(norm), ...expandCanonicalVariants(canonical)]) {
        if (variant) discoveredKeySet.add(variant);
      }
    }
    for (const hostInfo of antigravityHost.models.values()) {
      if (hostInfo.consumerActive !== true) continue;
      const hostVariants = [hostInfo.key, ...expandCanonicalVariants(hostInfo.key)];
      const alreadyTracked = hostVariants.some((v) => knownAliasSet.has(v));
      const alreadyDiscovered = hostVariants.some((v) => discoveredKeySet.has(v));
      if (!alreadyTracked && !alreadyDiscovered) {
        newModelsRadar.push({
          model: hostInfo.key,
          vendor: 'Antigravity',
          url: antigravityModelsUrl,
          official: null,
          litellm: lookupUpstreamByNormalizedId(hostInfo.key, litellmMap),
          openrouter: lookupUpstreamByNormalizedId(hostInfo.key, openrouterMap),
          consensusReady: false,
          stagedCatalogKey: hostInfo.key,
          note: `Antigravity 官网 models.md 已上线消费级模型 ${hostInfo.displayName}，但厂商定价页未提取到对应报价，需人工补充定价`,
        });
      }
    }
  }

  const expiring = collectExpiringIntervals(catalog, nowMs);

  const canSyncHostActiveModels = Boolean(
    filterByAntigravityHost && antigravityHost && pageAlerts.length === 0
  );
  const previewActiveList = Array.isArray(catalog.activeModels) ? [...catalog.activeModels] : [];
  if (canSyncHostActiveModels && stagedNewModels.length > 0) {
    for (const candidate of stagedNewModels) {
      if (antigravityHost.consumerKeys.has(candidate.catalogKey) && !previewActiveList.includes(candidate.catalogKey)) {
        previewActiveList.push(candidate.catalogKey);
      }
    }
  }
  const activeModelsSync = canSyncHostActiveModels
    ? syncActiveModelsWithHostCatalog(
        { ...catalog, activeModels: previewActiveList },
        antigravityHost,
        { mutate: false }
      )
    : { changed: false, added: [], removed: [] };

  // 5. 执行增量写入
  let filesModified = false;
  if (writeMode && (greenUpdates.length > 0 || stagedNewModels.length > 0 || activeModelsSync.changed)) {
    const todayDate = new Date(nowMs).toISOString().slice(0, 10);
    for (const item of greenUpdates) {
      applyVerifiedPriceUpdate(catalog, item.key, item.proposed, nowMs, { bumpVersion: false });
    }
    if (stagedNewModels.length > 0) {
      applyStagedNewModels(catalog, stagedNewModels, nowMs, {
        bumpVersion: false,
        promoteActiveKeys: filterByAntigravityHost && antigravityHost ? antigravityHost.consumerKeys : null,
      });
    }
    if (canSyncHostActiveModels) {
      syncActiveModelsWithHostCatalog(catalog, antigravityHost, { mutate: true });
    }
    catalog.pricingVersion = bumpCatalogVersion(catalog.pricingVersion, todayDate);
    catalog.pricingUpdatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
    const feed = buildPricingFeed(catalog);
    await writeFile(feedPath, JSON.stringify(feed, null, 2) + '\n', 'utf8');
    filesModified = true;
  }

  // 6. 决策分流：no_change / green_auto_merge / yellow_needs_review / fetch_failed
  let decision = 'no_change';
  const unapprovedNewModels = filterByAntigravityHost ? newModelsRadar.length > 0 : (newModelsRadar.length > 0 || stagedNewModels.length > 0);
  if (yellowItems.length > 0 || expiring.length > 0 || unapprovedNewModels) {
    decision = 'yellow_needs_review';
  } else if (greenUpdates.length > 0 || (filterByAntigravityHost && (stagedNewModels.length > 0 || activeModelsSync.changed))) {
    decision = 'green_auto_merge';
  } else if (pageAlerts.length > 0) {
    decision = 'fetch_failed';
  }

  const reviewRows = [...yellowItems, ...newModelsRadar.map((n) => ({ ...n, key: n.model, local: null, reasons: [n.note] }))].map(
    (item) => {
      const quote = item.official?.evidenceQuote ? ` (${String(item.official.evidenceQuote).replace(/\|/g, '/').slice(0, 80)})` : '';
      return `| \`${item.key}\` | ${formatPriceTuple(item.local)} | ${formatPriceTuple(item.official)}${quote} | ${formatPriceTuple(item.litellm)} | ${formatPriceTuple(item.openrouter)} |`;
    }
  );

  const geminiCacheSuffix = geminiUsage.cacheHits > 0 ? `, cacheHits: ${geminiUsage.cacheHits}` : '';
  const geminiTokenSummary = geminiUsage.hasUsage
    ? `, calls: ${geminiUsage.calls}${geminiCacheSuffix}, tokens: in=${geminiUsage.promptTokens.toLocaleString('en-US')} thoughts=${geminiUsage.thoughtsTokens.toLocaleString('en-US')} out=${geminiUsage.outputTokens.toLocaleString('en-US')} total=${geminiUsage.totalTokens.toLocaleString('en-US')}`
    : `, calls: ${geminiUsage.calls}${geminiCacheSuffix}`;

  const summaryLines = [
    '### Pricing Watch Auto-Audit Summary',
    '',
    `- **Decision**: \`${decision}\``,
    `- **Gemini Flash Extraction**: ${geminiApiKey ? `enabled (\`${geminiUsage.model}\`${geminiTokenSummary})` : 'skipped (GEMINI_API_KEY not set)'}`,
    `- **Verified Consensus Updates (Green)**: ${greenUpdates.length}`,
    `- **Auto-Staged Host Models**: ${stagedNewModels.length}`,
    ...(activeModelsSync.changed
      ? [
          `- **Active Models Sync**: +${activeModelsSync.added.length} / -${activeModelsSync.removed.length}` +
            ` (${[
              ...(activeModelsSync.added.length > 0 ? [`promoted: ${activeModelsSync.added.map((k) => `\`${k}\``).join(', ')}`] : []),
              ...(activeModelsSync.removed.length > 0 ? [`retired: ${activeModelsSync.removed.map((k) => `\`${k}\``).join(', ')}`] : []),
            ].join('; ')})`,
        ]
      : []),
    ...(filterByAntigravityHost ? [`- **Ignored Non-Antigravity Models**: ${filteredNonHostModels.length}`] : []),
    `- **Needs Review / Divergence / New Models (Yellow)**: ${yellowItems.length + newModelsRadar.length}`,
    `- **Expiring Promotional Intervals (<=14d)**: ${expiring.length}`,
    '',
    '| Vendor | HTTP | Status | Source URL |',
    '| :--- | :--- | :--- | :--- |',
    ...probeRows,
    '',
    ...(greenUpdates.length > 0
      ? [
          '#### Verified Consensus Updates Applied',
          '',
          '| Model | Old Rate | New Rate (Verified) | Evidence |',
          '| :--- | :--- | :--- | :--- |',
          ...greenUpdates.map(
            (g) =>
              `| \`${g.key}\` | ${formatPriceTuple(g.local)} | ${formatPriceTuple(g.proposed)} | ${String(g.official?.evidenceQuote ?? '').replace(/\|/g, '/').slice(0, 100)} |`
          ),
          '',
        ]
      : []),
    ...(stagedNewModels.length > 0
      ? [
          '#### Auto-Staged New Model Candidates (PR Ready for Review)',
          '',
          '| Catalog Key | Display Name | Staged Rate | Derived Aliases |',
          '| :--- | :--- | :--- | :--- |',
          ...stagedNewModels.map((s) => {
            const extraTag = s.proposed.contextTiers?.[0]
              ? ` (+>${formatThresholdTag(s.proposed.contextTiers[0].thresholdTokens)})`
              : s.proposed.promoSchedule
                ? ` (+promo<=${s.proposed.promoSchedule.validUntilDate})`
                : '';
            return `| \`${s.catalogKey}\` | ${s.displayName} | ${formatPriceTuple(s.proposed)}${extraTag} | ${Object.keys(s.aliases).length} |`;
          }),
          '',
        ]
      : []),
    ...(reviewRows.length > 0
      ? [
          '#### Needs-Review Comparison (4-Source Matrix)',
          '',
          '| Model | Local | Official (+Quote) | LiteLLM | OpenRouter |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...reviewRows,
          '',
          ...yellowItems.map((y) => `- **\`${y.key}\`**: ${y.reasons.join('；')}`),
          ...newModelsRadar.map((n) => `- **\`${n.model}\`** (新模型): ${n.note}`),
          '',
        ]
      : []),
    ...(expiring.length > 0
      ? [
          '#### Expiring Promotional Intervals',
          '',
          ...expiring.map((e) => `- \`${e.key}\`: validUntil \`${e.validUntil}\``),
          '',
        ]
      : []),
    ...(pageAlerts.length > 0
      ? [
          '#### Upstream Fetch Alerts',
          '',
          ...pageAlerts.map((a) => `- ${a}`),
          '',
        ]
      : []),
    ...(advisoryAlerts.length > 0
      ? [
          '#### Advisory Fetch Notices (Non-Blocking)',
          '',
          ...advisoryAlerts.map((a) => `- ${a}`),
          '',
        ]
      : []),
  ];

  const report = {
    decision,
    filesModified,
    geminiEnabled: Boolean(geminiApiKey),
    geminiUsage,
    filterByAntigravityHost,
    filteredNonHostModels,
    greenUpdates,
    stagedNewModels,
    activeModelsSync,
    yellowItems,
    newModelsRadar,
    expiring,
    pageAlerts,
    advisoryAlerts,
    summaryMarkdown: summaryLines.join('\n'),
  };

  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const filterByAntigravityHost = !args.includes('--no-host-filter');
  const bypassCache = args.includes('--bypass-cache');
  const cachePathIdx = args.indexOf('--cache-path');
  const cachePath = cachePathIdx >= 0 ? (args[cachePathIdx + 1] ?? '') : undefined;
  const report = await runAutoUpdatePricing({
    write,
    filterByAntigravityHost,
    ...(cachePath ? { cachePath } : {}),
    bypassCache,
  });
  console.log(report.summaryMarkdown);
  if (process.env.GITHUB_OUTPUT) {
    const { appendFile } = await import('node:fs/promises');
    const lines = [
      `decision=${report.decision}`,
      `files_modified=${report.filesModified ? 'true' : 'false'}`,
      `has_alert=${report.decision === 'yellow_needs_review' || report.decision === 'fetch_failed' ? 'true' : 'false'}`,
      `green_count=${report.greenUpdates.length}`,
      `staged_new_count=${report.stagedNewModels.length}`,
      `yellow_count=${report.yellowItems.length + report.newModelsRadar.length}`,
    ];
    await appendFile(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n', 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report.summaryMarkdown + '\n', 'utf8');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.stack ?? err?.message ?? String(err));
    process.exitCode = 1;
  });
}
