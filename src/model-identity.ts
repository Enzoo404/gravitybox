export const THINKING_EFFORT_SUFFIX_TOKENS =
  'extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking';

export const THINKING_EFFORT_DISPLAY_TOKENS =
  'extra[\\s_-]*high|extra[\\s_-]*low|x[\\s_-]*high|x[\\s_-]*low|extra|high|medium|low|minimal|max|thinking';

export const THINKING_EFFORT_SUFFIX_RE = new RegExp(
  `(?:-(?:${THINKING_EFFORT_SUFFIX_TOKENS}))+$`,
  'i',
);

export const THINKING_EFFORT_OR_LATEST_SUFFIX_RE = new RegExp(
  `(?:-(?:${THINKING_EFFORT_SUFFIX_TOKENS}|latest))+$`,
  'i',
);

export const TIERED_OR_THINKING_EFFORT_SUFFIX_RE = new RegExp(
  `(?:-(?:tiered|${THINKING_EFFORT_SUFFIX_TOKENS}))+$`,
  'i',
);

export type ThinkingEffortLevel =
  | 'minimal'
  | 'extra_low'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'thinking';

const EFFORT_WORD_MAP: Readonly<Record<string, ThinkingEffortLevel>> = {
  minimal: 'minimal',
  extra_low: 'extra_low',
  extralow: 'extra_low',
  xlow: 'extra_low',
  x_low: 'extra_low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  x_high: 'xhigh',
  extra_high: 'xhigh',
  extrahigh: 'xhigh',
  extra: 'xhigh',
  max: 'max',
  thinking: 'thinking',
};

/** Normalize a raw thinking effort token or label suffix into a canonical ThinkingEffortLevel. */
export function normalizeThinkingEffort(raw: unknown): ThinkingEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  let text = raw.trim();
  if (!text) return undefined;
  const paren = text.match(/^[（(]\s*([^）)]+)\s*[）)]$/);
  if (paren?.[1]) text = paren[1].trim();
  const canonicalKey = text.toLowerCase().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '');
  return Object.hasOwn(EFFORT_WORD_MAP, canonicalKey) ? EFFORT_WORD_MAP[canonicalKey] : undefined;
}

const TRAILING_PAREN_EFFORT_RE =
  /\s*[（(]\s*(extra[\s_-]*high|extra[\s_-]*low|x[\s_-]*high|x[\s_-]*low|extra|high|medium|low|minimal|thinking|max)\s*[）)]\s*$/i;
const TRAILING_SPACE_EFFORT_RE =
  /\s+(extra[\s_-]*high|extra[\s_-]*low|x[\s_-]*high|x[\s_-]*low|extra|high|medium|low|minimal|thinking|max)\s*$/i;
const TRAILING_HYPHEN_EFFORT_RE =
  /[-_](extra[-_]*high|extra[-_]*low|x[-_]*high|x[-_]*low|extra|high|medium|low|minimal|thinking|max)$/i;

export interface OrchestratorWrapperParseResult {
  isOrchestrator: boolean;
  inner: string;
  isParenForm: boolean;
  isTrailingSuffix: boolean;
}

/**
 * 若字符串为 `Orchestrator (...)` / `Orchestrator（...）` 且首尾括号平衡匹配，
 * 解包返回括号内部文本（保留嵌套括号，如 `Orchestrator (Gemini 4 Neon (High))` -> `Gemini 4 Neon (High)`）。
 * 未匹配时返回 null。
 */
export function unwrapBalancedOrchestratorParens(text: string): string | null {
  const trimmed = text.trim();
  const m = trimmed.match(/^(?:orchestrator|编排器)\s*[（(]/i);
  if (!m) return null;
  const openIdx = m[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '(' || ch === '（') {
      depth += 1;
    } else if (ch === ')' || ch === '）') {
      depth -= 1;
      if (depth === 0) {
        return i === trimmed.length - 1 ? trimmed.slice(openIdx + 1, i).trim() : null;
      }
    }
  }
  return null;
}

/**
 * 统一解析 Orchestrator 包装形态：
 * - 平衡半角/全角括号：`Orchestrator (Gemini 4 Neon (High))`、`Orchestrator（Neon）`
 * - 尾缀形式：`Gemini 4 Neon (Orchestrator)`、`Gemini 4 Neon（Orchestrator）`
 * - 多词前缀/分隔符形式：`Orchestrator Gemini 4 Neon`、`Orchestrator: Neon`
 * - 裸 `Orchestrator`
 */
export function parseOrchestratorWrapper(raw: string): OrchestratorWrapperParseResult {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { isOrchestrator: false, inner: '', isParenForm: false, isTrailingSuffix: false };
  }
  const balancedInner = unwrapBalancedOrchestratorParens(cleaned);
  if (balancedInner !== null) {
    return {
      isOrchestrator: true,
      inner: balancedInner,
      isParenForm: true,
      isTrailingSuffix: false,
    };
  }
  const trailingMatch = cleaned.match(/^(.+?)\s*[（(]\s*(?:orchestrator|编排器)\s*[）)]\s*$/i);
  if (trailingMatch?.[1]) {
    return {
      isOrchestrator: true,
      inner: trailingMatch[1].trim(),
      isParenForm: true,
      isTrailingSuffix: true,
    };
  }
  const prefixMatch = cleaned.match(/^(?:orchestrator|编排器)(?:\s*[:：·•/-]\s*|\s+)(.+)$/i);
  if (prefixMatch?.[1]) {
    return {
      isOrchestrator: true,
      inner: prefixMatch[1].trim(),
      isParenForm: false,
      isTrailingSuffix: false,
    };
  }
  if (/^(?:orchestrator|编排器)$/i.test(cleaned)) {
    return { isOrchestrator: true, inner: '', isParenForm: false, isTrailingSuffix: false };
  }
  return { isOrchestrator: false, inner: cleaned, isParenForm: false, isTrailingSuffix: false };
}

/**
 * 判断模型 ID 是否为编排器/协调器元模型（支持先剥离 Vertex/Google 等 provider 前缀与 `-disabled` 尾缀）。
 */
export function isOrchestratorModelId(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed) return false;
  const stripped = stripModelProviderPrefix(trimmed)
    .replace(/(?:^|[-_])disabled$/i, '')
    .trim()
    .toLowerCase();
  if (!stripped) return false;
  return (
    stripped === 'gemini-pro-coordinator'
    || stripped.startsWith('gemini-pro-coordinator-')
    || stripped.startsWith('gemini-pro-coordinator_')
    || stripped === 'gemini-pro-orchestrator'
    || stripped.startsWith('gemini-pro-orchestrator-')
    || stripped.startsWith('gemini-pro-orchestrator_')
    || stripped === 'orchestrator'
    || stripped.startsWith('orchestrator-')
    || stripped.startsWith('orchestrator_')
  );
}

/**
 * 判断展示名或标签是否为 Orchestrator 包装形态（涵盖半角/全角/嵌套括号、多词前缀与尾缀形式）。
 */
export function isOrchestratorDisplayName(displayName: unknown): boolean {
  if (typeof displayName !== 'string') return false;
  const trimmed = displayName.trim();
  if (!trimmed) return false;
  return parseOrchestratorWrapper(trimmed).isOrchestrator;
}

/**
 * 综合模型 ID 与展示名判断是否为 Antigravity 编排器元模型。
 */
export function isOrchestratorModelIdentity(id?: unknown, displayName?: unknown): boolean {
  return isOrchestratorModelId(id) || isOrchestratorDisplayName(id) || isOrchestratorDisplayName(displayName);
}

const CJK_EFFORT_DISPLAY_TOKENS =
  '极高|極高|超高|特高|极低|極低|超低|最低|最小|极简|極簡|最高|最大|中等|高|中|低|思考|推理';

const DISPLAY_EFFORT_PAREN_EN_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_EFFORT_PAREN_CJK_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS}|${CJK_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_EFFORT_PAREN_EN_PREVIEW_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS}|preview|trial|experimental)\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_EFFORT_PAREN_CJK_PREVIEW_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS}|preview|trial|experimental|${CJK_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_EFFORT_SPACE_EN_RE = new RegExp(
  `\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*$`,
  'i',
);
const DISPLAY_EFFORT_SPACE_CJK_RE = new RegExp(
  `(?:\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS})|(?:\\s+|(?<=[A-Za-z0-9]))(?:${CJK_EFFORT_DISPLAY_TOKENS}))\\s*$`,
  'i',
);
const DISPLAY_EFFORT_SPACE_PREVIEW_RE = new RegExp(
  `\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS}|preview|trial|experimental)\\s*$`,
  'i',
);
const DISPLAY_EFFORT_SPACE_CJK_PREVIEW_RE = new RegExp(
  `(?:\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS}|preview|trial|experimental)|(?:\\s+|(?<=[A-Za-z0-9]))(?:${CJK_EFFORT_DISPLAY_TOKENS}))\\s*$`,
  'i',
);
const DISPLAY_EFFORT_PAREN_INLINE_EN_RE = new RegExp(
  `[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]`,
  'gi',
);
const DISPLAY_EFFORT_PAREN_INLINE_CJK_RE = new RegExp(
  `[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS}|${CJK_EFFORT_DISPLAY_TOKENS})\\s*[）)]`,
  'gi',
);
const DISPLAY_EFFORT_TRAIL_EN_RE = new RegExp(
  `\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\b.*$`,
  'i',
);
const DISPLAY_EFFORT_TRAIL_CJK_RE = new RegExp(
  `(?:\\s+|(?<=[A-Za-z0-9]))(?:${CJK_EFFORT_DISPLAY_TOKENS})(?:\\s+.*|[.。]\\s*.*|[\\s⌃⌄^]*)$`,
);

export interface StripDisplayEffortSuffixOptions {
  /** 是否同时剥离中文思考档位词（括号与无括号形式，如 高|中|低|极高|思考），默认 false。 */
  includeCjkEffort?: boolean;
  /** 是否同时剥离预览/实验尾缀（preview|trial|experimental），默认 false。 */
  includePreviewTokens?: boolean;
  /** 是否按 HUD 宽松模式剥离行内括号 effort 与空格 effort 后的尾巴，默认 false。 */
  stripTrailingAfterSpaceEffort?: boolean;
}

/**
 * 剥离模型展示名末尾的思考档位/推理强度标签（支持半角/全角括号、空格/紧贴尾缀与多层嵌套，剥空时回退原文）。
 */
export function stripDisplayEffortSuffix(
  displayName: string,
  options?: StripDisplayEffortSuffixOptions,
): string {
  const trimmed = displayName.trim();
  if (!trimmed) return '';
  if (options?.stripTrailingAfterSpaceEffort) {
    const parenRe = options.includeCjkEffort
      ? DISPLAY_EFFORT_PAREN_INLINE_CJK_RE
      : DISPLAY_EFFORT_PAREN_INLINE_EN_RE;
    let cleaned = trimmed
      .replace(parenRe, '')
      .trim()
      .replace(DISPLAY_EFFORT_TRAIL_EN_RE, '')
      .trim();
    if (options.includeCjkEffort) {
      cleaned = cleaned.replace(DISPLAY_EFFORT_TRAIL_CJK_RE, '').trim();
    }
    return cleaned || trimmed;
  }
  const parenRe = options?.includePreviewTokens
    ? (options.includeCjkEffort ? DISPLAY_EFFORT_PAREN_CJK_PREVIEW_RE : DISPLAY_EFFORT_PAREN_EN_PREVIEW_RE)
    : (options?.includeCjkEffort ? DISPLAY_EFFORT_PAREN_CJK_RE : DISPLAY_EFFORT_PAREN_EN_RE);
  const spaceRe = options?.includePreviewTokens
    ? (options.includeCjkEffort ? DISPLAY_EFFORT_SPACE_CJK_PREVIEW_RE : DISPLAY_EFFORT_SPACE_PREVIEW_RE)
    : (options?.includeCjkEffort ? DISPLAY_EFFORT_SPACE_CJK_RE : DISPLAY_EFFORT_SPACE_EN_RE);
  let out = trimmed;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(parenRe, '').replace(spaceRe, '').trim();
    if (!next || next === out) break;
    out = next;
  }
  return out || trimmed;
}

function unwrapBalancedOrchestrator(text: string): string {
  return unwrapBalancedOrchestratorParens(text) ?? text;
}

function collectLabelEfforts(rawLabel: string): ThinkingEffortLevel[] {
  let cur = rawLabel.trim().replace(/\s*[（(]\s*orchestrator\s*[）)]\s*$/i, '').trim();
  if (!cur) return [];
  const collected: ThinkingEffortLevel[] = [];
  for (let i = 0; i < 5; i++) {
    const parenMatch = cur.match(TRAILING_PAREN_EFFORT_RE);
    if (parenMatch?.[1]) {
      const norm = normalizeThinkingEffort(parenMatch[1]);
      if (norm) collected.push(norm);
      cur = cur.slice(0, cur.length - parenMatch[0].length).trim();
      continue;
    }
    const spaceMatch = cur.match(TRAILING_SPACE_EFFORT_RE);
    if (spaceMatch?.[1] && cur.length > spaceMatch[0].length) {
      const norm = normalizeThinkingEffort(spaceMatch[1]);
      if (norm) collected.push(norm);
      cur = cur.slice(0, cur.length - spaceMatch[0].length).trim();
      continue;
    }
    const unwrapped = unwrapBalancedOrchestrator(cur);
    if (unwrapped !== cur) {
      cur = unwrapped;
      continue;
    }
    break;
  }
  return collected;
}

function collectModelIdEfforts(rawModelId: string): ThinkingEffortLevel[] {
  const stripped = stripModelProviderPrefix(rawModelId)
    .replace(/(?:^|[-_])disabled$/i, '')
    .trim()
    .replace(/\s*[（(]\s*orchestrator\s*[）)]\s*$/i, '')
    .trim();
  if (!stripped) return [];
  const collected: ThinkingEffortLevel[] = [];
  let cur = stripped;
  for (let i = 0; i < 5; i++) {
    const parenOrSpace = cur.match(TRAILING_PAREN_EFFORT_RE) ?? cur.match(TRAILING_SPACE_EFFORT_RE);
    if (parenOrSpace?.[1] && cur.length > parenOrSpace[0].length) {
      const norm = normalizeThinkingEffort(parenOrSpace[1]);
      if (norm) collected.push(norm);
      cur = cur.slice(0, cur.length - parenOrSpace[0].length).trim();
      continue;
    }
    const hyphenMatch = cur.match(TRAILING_HYPHEN_EFFORT_RE);
    if (hyphenMatch?.[1] && cur.length > hyphenMatch[0].length) {
      const norm = normalizeThinkingEffort(hyphenMatch[1]);
      if (norm) collected.push(norm);
      cur = cur.slice(0, cur.length - hyphenMatch[0].length);
      continue;
    }
    const metaSuffix = cur.match(/[-_](?:tiered|latest)$/i);
    if (metaSuffix && cur.length > metaSuffix[0].length) {
      cur = cur.slice(0, cur.length - metaSuffix[0].length);
      continue;
    }
    const unwrapped = unwrapBalancedOrchestrator(cur);
    if (unwrapped !== cur) {
      cur = unwrapped;
      continue;
    }
    break;
  }
  return collected;
}

/**
 * Extract thinking effort from raw modelId suffixes and display label suffixes.
 * Prefers explicit specific effort levels (e.g. high, xhigh, medium) over generic 'thinking'.
 */
export function extractThinkingEffort(
  modelId?: string | null,
  label?: string | null
): ThinkingEffortLevel | undefined {
  const idEfforts = typeof modelId === 'string' && modelId.trim() ? collectModelIdEfforts(modelId) : [];
  const labelEfforts = typeof label === 'string' && label.trim() ? collectLabelEfforts(label) : [];
  const specificId = idEfforts.find((e) => e !== 'thinking');
  if (specificId) return specificId;
  const specificLabel = labelEfforts.find((e) => e !== 'thinking');
  if (specificLabel) return specificLabel;
  if (idEfforts.includes('thinking') || labelEfforts.includes('thinking')) {
    return 'thinking';
  }
  return undefined;
}

/** Strip Vertex AI / GCP / Cloud publisher prefixes and RPC method suffixes while preserving case. */
export function stripModelProviderPrefix(name: string): string {
  return name.trim()
    .replace(/^(?:projects\/[^/]+\/locations\/[^/]+\/)?(?:publishers\/[^/]+\/)?models\//i, '')
    .replace(/^publishers\/[^/]+\/models\//i, '')
    .replace(/^(?:vertex_ai|google|anthropic|openai)\//i, '')
    .replace(/^models\//i, '')
    .replace(/:(?:predict|generateContent|streamGenerateContent)$/i, '');
}

/** Normalize spelling only; this does not authorize a model to inherit a price. */
export function normalizeModelId(name: string): string {
  return stripModelProviderPrefix(name)
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')
    .replace(/^claude-(opus|sonnet|haiku)-3\.([57])\b/, 'claude-3-$2-$1')
    .replace(/^claude-((?!thinking|preview|trial|latest|high|medium|low|max|minimal|xhigh|xlow|extrahigh|extralow|extra|tiered|fast|batch|exp)[a-z]{3,16})-(\d+)\.(\d+)/, 'claude-$1-$2-$3')
    .replace(/^claude-3\.([57])-(sonnet|haiku)/, 'claude-3-$1-$2')
    .replace(/^claude-(3)-(5|7)-(sonnet|haiku)/, 'claude-$1-$2-$3')
    .replace(/^claude-([4-9]|[1-9]\d+)\.(\d+)-((?!thinking|preview|trial|latest|high|medium|low|max|minimal|xhigh|xlow|extrahigh|extralow|extra|tiered|fast|batch|exp)[a-z]{3,16})/, 'claude-$3-$1-$2')
    .replace(/^claude-3\.([57])-/, 'claude-3-$1-');
}
