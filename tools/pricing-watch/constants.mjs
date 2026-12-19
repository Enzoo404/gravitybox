export const DEFAULT_CATALOG_PATH = new URL('../../assets/model-catalog.json', import.meta.url);

export const DEFAULT_FEED_PATH = new URL('../../assets/pricing-feed.json', import.meta.url);

export const DEFAULT_REPORT_PATH = new URL('../../pricing-watch-alert.json', import.meta.url);

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.8-flash';

export const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';

export const ANTIGRAVITY_MODELS_MD_URL = 'https://antigravity.google/docs/models.md';

export const ANTIGRAVITY_ENTERPRISE_MD_URL = 'https://antigravity.google/docs/enterprise.md';

export const MAX_PAGE_CHARS = 160_000;

export const WARN_HORIZON_MS = 14 * 24 * 60 * 60 * 1000;

export const RETIRED_EXPIRY_CUTOFF_MS = 30 * 24 * 60 * 60 * 1000;

export const HOST_LAG_GRACE_MS = 45 * 24 * 60 * 60 * 1000;

export const EXTRACTION_CACHE_VERSION = 1;

export const EXTRACTION_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const EXTRACTION_CACHE_PROMO_MARGIN_MS = 3 * 24 * 60 * 60 * 1000;

export const VALID_HOST_MODEL_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/;

export const NON_STANDARD_QUOTE_CHANNEL_RE =
  /\b(?:batch\s+(?:api|mode|pricing|tier)|flex\s+(?:api|tier|pricing)|priority\s+(?:api|tier|pricing)|provisioned\s+throughput|audio\s+(?:input|output|tokens)|video\s+(?:input|output|tokens)|image\s+(?:output|generation)|tts|stt|realtime\s+api)\b/i;

export const CONSENSUS_TOLERANCE = 0.01;

export const CONSENSUS_ABS_EPSILON = 0.0005;

export const MIN_PRICE_RATIO = 0.2;

export const MAX_PRICE_RATIO = 3.0;

export const MAX_SAFE_USD_PER_M = 500;

export const MIN_TIER_MULTIPLIER = 1.1;

export const MAX_TIER_MULTIPLIER = 4.0;

export const MAX_PROMO_POST_MULTIPLIER = 5.0;

export const VENDOR_CONTENT_ANCHORS = [
  {
    match: /cloud\.google\.com|ai\.google\.dev|aistudio\.google\.com/i,
    anchor: /gemini|token|pricing/i,
    vendor: 'Google',
  },
  {
    match: /anthropic\.com|platform\.claude\.com/i,
    anchor: /claude|million\s+tokens|mtok|pricing/i,
    vendor: 'Anthropic',
  },
  { match: /openai\.com/i, anchor: /gpt|token|pricing/i, vendor: 'OpenAI' },
];

// 内部实验/测试/别名衍生条目不做上游一对一自动调价，避免每日因上游无报价产生误报
export const INTERNAL_DERIVATIVE_RE =
  /(?:^|[-_])(?:trial|control|tiered|safety[-_]le|exp[-_][a-z0-9]+|n|a|default)(?:$|[-_])/i;

// 无版本号的独立 Gemini 代号（如 gemini-helium），排除泛用系列名与非对话/功能词
const NON_CODENAME_GEMINI_TOKENS_SRC =
  'pro|flash|ultra|nano|omni|live|exp|experimental|latest|preview|trial|default|thinking|robotics|code|vision|chat|text|base|mini|lite|fast|plus|max|high|medium|low|extra|xhigh|xlow|tiered|control|batch|audio|realtime|image|video|tts|stt|transcribe|embed|search|moderation|computer|cyber|deep|grounding|learnlm|imagen|veo|lyria|gemma';

export const UNVERSIONED_GEMINI_CODENAME_RE = new RegExp(
  `^gemini-(?!(?:${NON_CODENAME_GEMINI_TOKENS_SRC})(?:$|-))([a-z]{3,20})$`,
  'i',
);

// 仅作为新模型雷达候选的现代主流对话模型族，过滤老旧历史模型与非文本模态条目
export const MODERN_RADAR_MODEL_RE = new RegExp(
  `^(?:gemini-(?:3\\.[5-9]|(?:[4-9]|[1-9]\\d+)(?:\\.\\d+)?|(?!(?:${NON_CODENAME_GEMINI_TOKENS_SRC})(?:$|-))[a-z]{3,20}$)|claude-(?:(?:sonnet|opus|haiku|[a-z]{3,16})-(?:[4-9]|[1-9]\\d+)|(?:[4-9]|[1-9]\\d+)(?:[-.]\\d+)?-(?:sonnet|opus|haiku|[a-z]{3,16}))|gpt-(?:4\\.[5-9]|(?:[5-9]|[1-9]\\d+)(?:\\.\\d+)?)|o(?:[3-9]|[1-9]\\d+)(?:-|$))`,
  'i',
);

export const IGNORED_RADAR_SUFFIX_RE =
  /(?:batch|audio|realtime|image|video|tts|stt|transcribe|embed|moderation|search|deep-research|computer-use|cyber-permissive|free|:free|:extended)/i;

// 常见目录 key 到官方/LiteLLM 常见别名的补充映射
export const CATALOG_TO_UPSTREAM_ALIASES = {
  'gemini-4-carbon': ['gemini-4-carbon', 'gemini-4.0-carbon', 'gemini-4-pro'],
  'gemini-4-argon': ['gemini-4-argon', 'gemini-4.0-argon'],
  'gemini-4-neon': ['gemini-4-neon', 'gemini-4.0-neon'],
  'gemini-4-hydrogen': ['gemini-4-hydrogen', 'gemini-4.0-hydrogen'],
  'gemini-helium': ['gemini-helium', 'gemini-4-helium'],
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

export const GEMINI_EXTRACTION_SCHEMA = {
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

export const CLAUDE_FAMILY_TOKEN_SRC =
  '(?!thinking|preview|trial|latest|high|medium|low|max|minimal|xhigh|xlow|extra|tiered|fast|batch|exp)[a-z]{3,16}';

export const CLAUDE_FAMILY_HYPHEN_RE = new RegExp(`^(claude-${CLAUDE_FAMILY_TOKEN_SRC}-)(\\d+)\\.(\\d+)$`, 'i');

export const CLAUDE_FAMILY_DOT_RE = new RegExp(`^(claude-${CLAUDE_FAMILY_TOKEN_SRC}-)(\\d+)-(\\d+)$`, 'i');

export const CLAUDE_FAMILY_FWD_RE = new RegExp(`^claude-(${CLAUDE_FAMILY_TOKEN_SRC})-(\\d+)[.-](\\d+)$`, 'i');

export const CLAUDE_FAMILY_REV_RE = new RegExp(`^claude-(\\d+)[.-](\\d+)-(${CLAUDE_FAMILY_TOKEN_SRC})$`, 'i');

export function roundRate(value) {
  return Math.round(Number(value) * 1e6) / 1e6;
}

export function ratesClose(a, b, tolerance = CONSENSUS_TOLERANCE) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const diff = Math.abs(a - b);
  if (diff <= CONSENSUS_ABS_EPSILON) return true;
  const denom = Math.max(Math.abs(a), Math.abs(b), 0.01);
  return diff / denom <= tolerance;
}

export function normalizeIsoDateOnly(raw) {
  const m = String(raw ?? '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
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

export function nextDayStartIso(isoDate) {
  const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  const nextMs = Date.UTC(y, m - 1, d) + 86_400_000;
  return new Date(nextMs).toISOString().slice(0, 10) + 'T00:00:00Z';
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

export function expandCanonicalVariants(normKey) {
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

export function canonicalCatalogKeyForNewModel(normId) {
  return String(normId ?? '')
    .trim()
    .toLowerCase()
    .replace(CLAUDE_FAMILY_REV_RE, 'claude-$3-$1-$2')
    .replace(CLAUDE_FAMILY_HYPHEN_RE, '$1$2-$3');
}
