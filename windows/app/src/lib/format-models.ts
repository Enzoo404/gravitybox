import modelCatalogJson from '@root-assets/model-catalog.json';
import type { ModelUsageRaw } from './types';
import { translate, type ResolvedLocale } from './i18n';

const CATALOG_NAMES: Record<string, string> =
  ((modelCatalogJson as { names?: Record<string, string> })?.names) ?? {};

const STANDALONE_GEMINI_RE = /^gemini-(?:((?:3\.[5-9]|[4-9](?:\.[0-9]+)?))-)?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/i;
const UNVERSIONED_GEMINI_EXCLUDED = new Set(['pro', 'flash', 'orchestrator', 'worker', 'coordinator', 'default']);
const THINKING_SUFFIX_RE =
  /(?:-(?:tiered|extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|thinking|max))+$/i;

const EFFORT_SET = new Set([
  'high', 'medium', 'low', 'extra low', 'extra-low',
  'xhigh', 'extra', 'extra high', 'extra-high',
  'minimal', 'max',
]);

function formatStandaloneGemini(stripped: string): string | null {
  const m = STANDALONE_GEMINI_RE.exec(stripped);
  if (!m) return null;
  const ver = m[1];
  const rawSlug = m[2];
  if (!ver) {
    if (rawSlug.includes('-') || UNVERSIONED_GEMINI_EXCLUDED.has(rawSlug.toLowerCase())) {
      return null;
    }
    return `Gemini ${rawSlug[0].toUpperCase()}${rawSlug.slice(1).toLowerCase()}`;
  }
  const code = rawSlug
    .split('-')
    .map((s) => (s ? s[0].toUpperCase() + s.slice(1) : s))
    .join(' ');
  return `Gemini ${ver} ${code}`;
}

function humanizeKnownModelSlug(slug: string): string | null {
  const mGemini = /^gemini-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/i.exec(slug);
  if (mGemini) {
    const ver = mGemini[1];
    const rest = mGemini[2]
      .split('-')
      .map((s) => (s ? s[0].toUpperCase() + s.slice(1) : s))
      .join(' ');
    return `Gemini ${ver} ${rest}`;
  }
  const mClaude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/i.exec(slug);
  if (mClaude) {
    const family = mClaude[1][0].toUpperCase() + mClaude[1].slice(1).toLowerCase();
    const ver = mClaude[3] ? `${mClaude[2]}.${mClaude[3]}` : mClaude[2];
    return `Claude ${family} ${ver}`;
  }
  const mGpt = /^gpt-(\d+(?:\.\d+)?[a-z]?)(?:-([a-z0-9-]+))?$/i.exec(slug);
  if (mGpt) {
    const ver = mGpt[1];
    const rest = mGpt[2]
      ? ' ' + mGpt[2].split('-').map((s) => (s === 'mini' ? 'mini' : s ? s[0].toUpperCase() + s.slice(1) : s)).join(' ')
      : '';
    return `GPT-${ver}${rest}`;
  }
  return null;
}

export function modelDisplayName(identifier: string): string {
  const trimmed = identifier.trim();
  if (!trimmed) return identifier;
  const lower = trimmed.toLowerCase();
  if (CATALOG_NAMES[lower]) return CATALOG_NAMES[lower];
  if (lower.startsWith('google/') && CATALOG_NAMES[lower.slice(7)]) {
    return CATALOG_NAMES[lower.slice(7)];
  }

  for (const [open, close] of [[' (', ')'], ['（', '）'], ['(', ')']] as const) {
    if (trimmed.endsWith(close)) {
      const idx = trimmed.lastIndexOf(open);
      if (idx > 0) {
        const baseRaw = trimmed.slice(0, idx).trim();
        const innerRaw = trimmed.slice(idx + open.length, -close.length).trim();
        if (baseRaw && innerRaw) {
          const baseDisplay = CATALOG_NAMES[baseRaw.toLowerCase()] ?? humanizeKnownModelSlug(baseRaw.toLowerCase()) ?? baseRaw;
          if (EFFORT_SET.has(innerRaw.toLowerCase())) return baseDisplay;
          return `${baseDisplay} ${innerRaw}`;
        }
      }
    }
  }

  const suffixTable: Array<[string, string | null]> = [
    ['-extra-high-thinking', 'Thinking'],
    ['-extra-low-thinking', 'Thinking'],
    ['-xhigh-thinking', 'Thinking'],
    ['-extra-thinking', 'Thinking'],
    ['-high-thinking', 'Thinking'],
    ['-medium-thinking', 'Thinking'],
    ['-low-thinking', 'Thinking'],
    ['-minimal-thinking', 'Thinking'],
    ['-max-thinking', 'Thinking'],
    ['-thinking', 'Thinking'],
    ['-extra', null],
    ['-preview', 'Preview'],
  ];
  const stripped = lower.startsWith('google/') ? lower.slice(7) : lower;
  for (const [suffix, label] of suffixTable) {
    if (stripped.endsWith(suffix)) {
      const baseKey = stripped.slice(0, -suffix.length);
      const baseName = CATALOG_NAMES[baseKey] ?? formatStandaloneGemini(baseKey) ?? humanizeKnownModelSlug(baseKey);
      if (baseName) return label ? `${baseName} ${label}` : baseName;
    }
  }

  const effortStripped = stripped.replace(THINKING_SUFFIX_RE, '');
  if (effortStripped && effortStripped !== stripped) {
    const baseName =
      CATALOG_NAMES[effortStripped] ??
      formatStandaloneGemini(effortStripped) ??
      humanizeKnownModelSlug(effortStripped);
    if (baseName) return baseName;
  }

  const standalone = formatStandaloneGemini(stripped);
  if (standalone) return standalone;
  const humanized = humanizeKnownModelSlug(stripped);
  if (humanized) return humanized;
  return trimmed;
}

export function localizedModelLabel(raw: string | undefined | null, locale: ResolvedLocale): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '未知模型' || trimmed.toLowerCase() === 'unknown model') {
    return translate(locale, 'menu_panel.unknown_model');
  }
  return trimmed;
}

export function modelRowDisplayLabel(
  row: { model?: string | null; displayName?: string | null; display_name?: string | null },
  locale: ResolvedLocale,
): string {
  const raw = (row.model ?? '').trim();
  if (!raw || raw === '未知模型' || raw.toLowerCase() === 'unknown model') {
    return localizedModelLabel(raw, locale);
  }
  const explicit = (row.displayName ?? row.display_name ?? '').trim();
  if (explicit && explicit !== '未知模型' && explicit.toLowerCase() !== 'unknown model') {
    return explicit;
  }
  return localizedModelLabel(modelDisplayName(raw), locale);
}

export function inferredBrands(title: string): Array<'gemini' | 'claude' | 'openai'> {
  const lower = title.toLowerCase();
  if (lower.includes('claude') && (lower.includes('gpt') || lower.includes('openai'))) {
    return ['claude', 'openai'];
  }
  if (
    lower.includes('gemini') ||
    lower.includes('orchestrator') ||
    lower.includes('argon') ||
    lower.includes('carbon') ||
    lower.includes('neon') ||
    lower.includes('hydrogen') ||
    lower.includes('helium')
  ) {
    return ['gemini'];
  }
  if (lower.includes('claude')) return ['claude'];
  if (lower.includes('gpt') || lower.includes('openai') || /(?:^|\b)o[1-9](?:$|[-_\s])/.test(lower)) {
    return ['openai'];
  }
  return [];
}


export function baseModelKey(rawModel: string): string {
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed === '未知模型' || trimmed.toLowerCase() === 'unknown model') {
    return trimmed;
  }
  const stripped = trimmed.replace(THINKING_SUFFIX_RE, '').trim();
  return stripped || trimmed;
}

export interface FoldedModelUsage {
  model: string;
  displayName?: string;
  modelId: string;
  thinkingEffort?: string | null;
  totalTokens: number;
  promptTokens: number;
  candidatesTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  requestCount: number;
  estimatedUsd: number;
  unpricedTokens: number;
  priced: boolean;
  partiallyPriced: boolean;
  pricingStatus: string;
  avgOutputTps?: number | null;
  medianOutputTps?: number | null;
  speedSampleCount?: number;
  speedOutputTokens?: number;
  speedDurationSeconds?: number;
}

function readPositiveTpsValue(raw: number | null | undefined): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

function readOptionalPositiveTps(item: {
  avgOutputTps?: number | null;
  avg_output_tps?: number | null;
  medianOutputTps?: number | null;
  median_output_tps?: number | null;
  outputTps?: number | null;
  output_tps?: number | null;
}): number | null {
  return (
    readPositiveTpsValue(item.avgOutputTps) ??
    readPositiveTpsValue(item.avg_output_tps) ??
    readPositiveTpsValue(item.medianOutputTps) ??
    readPositiveTpsValue(item.median_output_tps) ??
    readPositiveTpsValue(item.outputTps) ??
    readPositiveTpsValue(item.output_tps)
  );
}

export function formatOutputTps(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return `${value.toFixed(1)} tok/s`;
}

export function thinkingEffortDisplayLabel(raw: string | null | undefined): string | null {
  const key = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  switch (key) {
    case 'minimal':
      return 'Minimal';
    case 'x_low':
    case 'xlow':
    case 'extra_low':
    case 'extralow':
      return 'Extra Low';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Medium';
    case 'high':
      return 'High';
    case 'x_high':
    case 'xhigh':
    case 'extra_high':
    case 'extrahigh':
    case 'extra':
      return 'XHigh';
    case 'max':
      return 'Max';
    case 'thinking':
      return 'Thinking';
    default:
      return null;
  }
}


export function normalizeEffortModelRows(rows: ModelUsageRaw[]): FoldedModelUsage[] {
  const out: FoldedModelUsage[] = rows.map((item) => {
    const raw = (item.model ?? '').trim();
    const explicitDisplay = (item.displayName ?? item.display_name ?? '').trim();
    const total = Number(item.totalTokens ?? item.total_tokens ?? 0) || 0;
    const input = Number(item.promptTokens ?? item.input_tokens ?? 0) || 0;
    const output = Number(item.candidatesTokens ?? item.output_tokens ?? 0) || 0;
    const cached = Number(item.cachedTokens ?? item.cached_tokens ?? 0) || 0;
    const cacheWrite = Number(item.cacheWriteTokens ?? item.cache_write_tokens ?? 0) || 0;
    const req = Number(item.requestCount ?? item.request_count ?? 0) || 0;
    const usd = Number(item.estimatedUsd ?? item.estimated_usd ?? 0) || 0;
    const unpriced = Number(item.unpricedTokens ?? item.unpriced_tokens ?? 0) || 0;
    const itemPartial = item.partiallyPriced === true;
    const itemPriced = item.priced ?? (usd > 0 || (unpriced === 0 && total > 0 && item.priced === undefined));
    const avgOutputTps = readOptionalPositiveTps(item);
    const medianOutputTps =
      readPositiveTpsValue(item.medianOutputTps) ??
      readPositiveTpsValue(item.median_output_tps) ??
      avgOutputTps;
    return {
      model: raw,
      ...(explicitDisplay ? { displayName: explicitDisplay } : {}),
      modelId: String(item.modelId ?? item.model_id ?? raw),
      thinkingEffort: item.thinkingEffort ?? item.thinking_effort ?? null,
      totalTokens: total,
      promptTokens: input,
      candidatesTokens: output,
      cachedTokens: cached,
      cacheWriteTokens: cacheWrite,
      requestCount: req,
      estimatedUsd: usd,
      unpricedTokens: unpriced,
      priced: Boolean(itemPriced && !itemPartial && unpriced === 0),
      partiallyPriced: Boolean(itemPartial || ((itemPriced || usd > 0) && unpriced > 0)),
      pricingStatus: String(item.pricingStatus ?? ''),
      avgOutputTps,
      medianOutputTps,
      speedSampleCount: Number(item.speedSampleCount ?? item.speed_sample_count ?? 0) || 0,
      speedOutputTokens: Number(item.speedOutputTokens ?? item.speed_output_tokens ?? 0) || 0,
      speedDurationSeconds: Number(item.speedDurationSeconds ?? item.speed_duration_seconds ?? 0) || 0,
    };
  });
  return sortModelsByUsage(out);
}

export function foldThinkingVariants(rows: ModelUsageRaw[]): FoldedModelUsage[] {
  const order: string[] = [];
  const map = new Map<string, {
    model: string;
    displayName?: string;
    modelId: string;
    total: number;
    input: number;
    output: number;
    cached: number;
    cacheWrite: number;
    req: number;
    usd: number;
    unpriced: number;
    anyPriced: boolean;
    allPriced: boolean;
    anyExpired: boolean;
    pricingStatus: string;
    medianOutputTps: number | null;
    bestSpeedSampleCount: number;
    speedSampleCount: number;
    speedOutputTokens: number;
    speedDurationSeconds: number;
  }>();

  for (const item of rows) {
    const raw = (item.model ?? '').trim();
    const explicitDisplay = (item.displayName ?? item.display_name ?? '').trim();
    const folded = baseModelKey(raw);
    const key = folded ? folded.toLowerCase() : `__empty__:${order.length}`;
    const total = Number(item.totalTokens ?? item.total_tokens ?? 0) || 0;
    const input = Number(item.promptTokens ?? item.input_tokens ?? 0) || 0;
    const output = Number(item.candidatesTokens ?? item.output_tokens ?? 0) || 0;
    const cached = Number(item.cachedTokens ?? item.cached_tokens ?? 0) || 0;
    const cacheWrite = Number(item.cacheWriteTokens ?? item.cache_write_tokens ?? 0) || 0;
    const req = Number(item.requestCount ?? item.request_count ?? 0) || 0;
    const usd = Number(item.estimatedUsd ?? item.estimated_usd ?? 0) || 0;
    const unpriced = Number(item.unpricedTokens ?? item.unpriced_tokens ?? 0) || 0;
    const itemPartial = item.partiallyPriced === true;
    const itemPriced = item.priced ?? (usd > 0 || (unpriced === 0 && total > 0 && item.priced === undefined));
    const effectivePriced = itemPriced || itemPartial;
    const status = String(item.pricingStatus ?? '');
    const itemExpired = status === 'expired';
    const rawId = String(item.modelId ?? item.model_id ?? raw);
    const tps = readOptionalPositiveTps(item);
    const sampleCount = Number(item.speedSampleCount ?? item.speed_sample_count ?? 0) || 0;
    const speedTokens = Math.max(0, Number(item.speedOutputTokens ?? item.speed_output_tokens ?? 0) || 0);
    const speedDuration = Math.max(0, Number(item.speedDurationSeconds ?? item.speed_duration_seconds ?? 0) || 0);

    const existing = map.get(key);
    if (existing) {
      existing.total += total;
      existing.input += input;
      existing.output += output;
      existing.cached += cached;
      existing.cacheWrite += cacheWrite;
      existing.req += req;
      existing.usd += usd;
      existing.unpriced += unpriced;
      existing.anyPriced = existing.anyPriced || effectivePriced;
      existing.allPriced = existing.allPriced && itemPriced && !itemPartial;
      existing.anyExpired = existing.anyExpired || itemExpired;
      if (raw.toLowerCase() === folded.toLowerCase()) {
        existing.model = raw;
        if (explicitDisplay) existing.displayName = explicitDisplay;
      } else if (!existing.displayName && explicitDisplay) {
        existing.displayName = explicitDisplay;
      }
      if ((!existing.pricingStatus || existing.pricingStatus === 'unpriced') && status && status !== 'unpriced') {
        existing.pricingStatus = status;
      }
      if (speedTokens > 0 && speedDuration > 0) {
        existing.speedOutputTokens += speedTokens;
        existing.speedDurationSeconds += speedDuration;
      }
      if (tps !== null && (existing.medianOutputTps === null || sampleCount > existing.bestSpeedSampleCount)) {
        existing.medianOutputTps = tps;
        existing.bestSpeedSampleCount = sampleCount;
      }
      existing.speedSampleCount += sampleCount;
    } else {
      order.push(key);
      const hasWeightedParts = speedTokens > 0 && speedDuration > 0;
      map.set(key, {
        model: folded || raw,
        ...(explicitDisplay ? { displayName: explicitDisplay } : {}),
        modelId: rawId || folded || raw,
        total,
        input,
        output,
        cached,
        cacheWrite,
        req,
        usd,
        unpriced,
        anyPriced: effectivePriced,
        allPriced: itemPriced && !itemPartial,
        anyExpired: itemExpired,
        pricingStatus: status,
        medianOutputTps: tps,
        bestSpeedSampleCount: tps !== null ? sampleCount : -1,
        speedSampleCount: sampleCount,
        speedOutputTokens: hasWeightedParts ? speedTokens : 0,
        speedDurationSeconds: hasWeightedParts ? speedDuration : 0,
      });
    }
  }

  return order.map((k) => {
    const b = map.get(k)!;
    const partiallyPriced = b.anyPriced && (!b.allPriced || b.unpriced > 0);
    const priced = b.allPriced && b.unpriced === 0;
    const weightedTps =
      b.speedOutputTokens > 0 && b.speedDurationSeconds > 0
        ? Math.round((b.speedOutputTokens / b.speedDurationSeconds) * 10) / 10
        : null;
    const resolvedTps = weightedTps && weightedTps > 0 ? weightedTps : b.medianOutputTps;
    return {
      model: b.model,
      ...(b.displayName ? { displayName: b.displayName } : {}),
      modelId: b.modelId,
      totalTokens: b.total,
      promptTokens: b.input,
      candidatesTokens: b.output,
      cachedTokens: b.cached,
      cacheWriteTokens: b.cacheWrite,
      requestCount: b.req,
      estimatedUsd: b.usd,
      unpricedTokens: b.unpriced,
      priced,
      partiallyPriced,
      pricingStatus: b.anyExpired ? 'expired' : b.pricingStatus,
      avgOutputTps: resolvedTps,
      medianOutputTps: resolvedTps,
      speedSampleCount: b.speedSampleCount,
      speedOutputTokens: b.speedOutputTokens,
      speedDurationSeconds: b.speedDurationSeconds,
    };
  });
}

export function sortModelsByUsage(rows: FoldedModelUsage[]): FoldedModelUsage[] {
  return [...rows].sort((a, b) => {
    if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
    if (Math.abs(a.estimatedUsd - b.estimatedUsd) > 1e-12) return b.estimatedUsd - a.estimatedUsd;
    return b.requestCount - a.requestCount;
  });
}
