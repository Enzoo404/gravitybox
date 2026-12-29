import { translate, type ResolvedLocale } from './i18n';
import { inferredBrands, localizeCountdown, modelDisplayName } from './format';

export interface QuotaWindowView {
  id: string;
  period: string;
  label: string;
  percentage: number | null;
  known: boolean;
  stale: boolean;
  resetCountdown: string;
  resetTime: string | null;
  resetText: string;
  placeholder: string;
  unknownReason: string;
}

export interface QuotaGroupView {
  key: string;
  displayName: string;
  summaryLabel: string;
  brands: Array<'gemini' | 'claude' | 'openai'>;
  isStandalone: boolean;
  availability: string;
  quotaState: string;
  windows: QuotaWindowView[];
  message: string;
  primaryPercentage: number | null;
}

export interface QuotaContractView {
  hasContract: boolean;
  displayGroups: QuotaGroupView[];
  coreGroups: QuotaGroupView[];
  standaloneGroups: QuotaGroupView[];
  quotaWarnings: string[];
  refreshComplete: boolean | null;
  refreshMessage: string;
  standbyMode: string | null;
  argonPooledInFamily?: string | null;
  carbonPooledInFamily?: string | null;
  argonMessage?: string;
  carbonMessage?: string;
}

const ORCHESTRATOR_RE = /^orchestrator(?:[-_].+|\s*\([^)]*\)|\s+.+)?$/i;

export function isOrchestratorMetaModel(id?: string, displayName?: string): boolean {
  const rawId = (id ?? '').trim().toLowerCase();
  if (rawId) {
    if (
      rawId === 'gemini-pro-coordinator' ||
      rawId === 'gemini-pro-orchestrator' ||
      rawId.startsWith('gemini-pro-orchestrator-') ||
      ORCHESTRATOR_RE.test(rawId)
    ) {
      return true;
    }
  }
  const rawDisplay = (displayName ?? '').trim();
  if (rawDisplay && ORCHESTRATOR_RE.test(rawDisplay)) return true;
  return false;
}

export function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asFraction(v: unknown): number | null {
  const n = asNum(v);
  if (n === null || n < 0 || n > 1) return null;
  return n;
}

export function parseResetDate(raw: string | null): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return new Date(parsed);
  const num = Number(trimmed);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num < 1e11 ? num * 1000 : num);
  }
  return null;
}

export function formatLocalCountdown(resetDate: Date, nowMs: number, locale: ResolvedLocale): string {
  const diffSec = (resetDate.getTime() - nowMs) / 1000;
  if (diffSec <= 0) return translate(locale, 'quota.countdown.overdue');
  if (diffSec <= 60) return translate(locale, 'quota.countdown.soon');
  const totalMin = Math.floor(diffSec / 60);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return translate(locale, 'quota.countdown.days_hours', { days, hours });
  }
  if (hours > 0) {
    return translate(locale, 'quota.countdown.hours_mins', { hours, mins });
  }
  return translate(locale, 'quota.countdown.mins', { mins });
}

export function localizedWindowLabel(period: string, rawLabel: string, locale: ResolvedLocale): string {
  const p = period.trim().toLowerCase();
  if (p === '5h' || p === 'fivehour') return translate(locale, 'common.period.5h');
  if (p === 'weekly') return translate(locale, 'common.period.weekly');
  if (p === 'daily' || p === 'day' || p === '24h') return translate(locale, 'common.period.daily');
  if (p === 'unspecified') return translate(locale, 'quota.model_quota');

  const trimmed = rawLabel.trim();
  if (!trimmed || ['周期未知', 'Unknown Cycle', 'unspecified'].includes(trimmed)) {
    return translate(locale, 'quota.model_quota');
  }
  if (['5小时', '5 小时', '5 Hours', '5h'].includes(trimmed)) return translate(locale, 'common.period.5h');
  if (['每周', 'Weekly'].includes(trimmed)) return translate(locale, 'common.period.weekly');
  if (['每日', 'Daily'].includes(trimmed)) return translate(locale, 'common.period.daily');
  if (['模型配额', 'Model Quota'].includes(trimmed)) return translate(locale, 'quota.model_quota');
  return trimmed;
}

function normalizeBrands(
  rawBrands: unknown,
  fallbackTitle: string,
  key: string,
): Array<'gemini' | 'claude' | 'openai'> {
  const out: Array<'gemini' | 'claude' | 'openai'> = [];
  if (Array.isArray(rawBrands)) {
    for (const b of rawBrands) {
      const low = String(b ?? '')
        .trim()
        .toLowerCase();
      const mapped: Array<'gemini' | 'claude' | 'openai'> =
        low === 'gemini'
          ? ['gemini']
          : low === 'claude'
            ? ['claude']
            : low === 'gpt' || low === 'openai'
              ? ['openai']
              : inferredBrands(low);
      for (const m of mapped) {
        if (!out.includes(m)) out.push(m);
      }
    }
  }
  if (out.length > 0) return out;
  return inferredBrands(`${key} ${fallbackTitle}`);
}

function buildResetText(
  percentage: number | null,
  stale: boolean,
  resetCountdown: string,
  resetTime: string | null,
  standbyMode: string | null,
  nowMs: number,
  locale: ResolvedLocale,
  compact: boolean,
): string {
  if (percentage === null) return '';
  const resetDate = parseResetDate(resetTime);
  const overdue =
    (resetDate !== null && resetDate.getTime() <= nowMs) ||
    ['重置时间已过', '已过'].includes(resetCountdown.trim()) ||
    /overdue/i.test(resetCountdown);

  if (standbyMode === 'snapshot_cooling' || standbyMode === 'snapshot_cooldown_elapsed') {
    if (overdue) {
      return translate(locale, compact ? 'accounts.standby.likely_reset' : 'accounts.standby.likely_reset_sync');
    }
    if (resetDate) return formatLocalCountdown(resetDate, nowMs, locale);
    return localizeCountdown(resetCountdown, locale);
  }

  const effectiveStale = stale || (resetDate !== null && resetDate.getTime() <= nowMs);
  const countdown = resetDate
    ? formatLocalCountdown(resetDate, nowMs, locale)
    : localizeCountdown(resetCountdown, locale);
  if (effectiveStale) {
    const staleWord = translate(locale, 'quota.stale_data');
    return countdown ? `${staleWord} · ${countdown}` : staleWord;
  }
  return countdown;
}

export function parseGroupWindow(
  raw: Record<string, unknown>,
  availability: string,
  standbyMode: string | null,
  nowMs: number,
  locale: ResolvedLocale,
  compact: boolean,
): QuotaWindowView {
  const id = String(raw.id ?? '').trim();
  const period = String(raw.period ?? '').trim() || id || 'unspecified';
  const rawLabel = String(raw.label ?? '').trim();
  const knownFlag = raw.known === true;
  const remaining = asFraction(raw.remaining);
  const stale = raw.stale === true;
  const resetCountdown = String(raw.resetCountdown ?? '').trim();
  const resetTime = String(raw.resetTime ?? '').trim() || null;
  const unknownReason = String(raw.unknownReason ?? '').trim();

  const known = knownFlag && remaining !== null;
  const percentage = known ? Math.round(Math.min(1, Math.max(0, remaining!)) * 100) : null;
  const resetDate = parseResetDate(resetTime);
  const isStandbySnapshot = standbyMode === 'snapshot_cooling' || standbyMode === 'snapshot_cooldown_elapsed';
  const overdueReset =
    (resetDate !== null && resetDate.getTime() <= nowMs) ||
    ['重置时间已过', '已过'].includes(resetCountdown.trim()) ||
    /overdue/i.test(resetCountdown);
  const effectiveStale = stale || (!isStandbySnapshot && overdueReset);
  const resetText = buildResetText(
    percentage,
    effectiveStale,
    resetCountdown,
    resetTime,
    standbyMode,
    nowMs,
    locale,
    compact,
  );

  let placeholder = translate(locale, 'common.unknown');
  if (effectiveStale && percentage === null) placeholder = translate(locale, 'quota.stale');
  else if (availability === 'disabled') placeholder = translate(locale, 'common.unavailable');
  else if (unknownReason.includes('失败') || /fail/i.test(unknownReason)) {
    placeholder = translate(locale, 'quota.read_failed');
  }

  return {
    id: id || period,
    period,
    label: localizedWindowLabel(period, rawLabel, locale),
    percentage,
    known,
    stale: effectiveStale,
    resetCountdown,
    resetTime,
    resetText,
    placeholder,
    unknownReason,
  };
}

export function inferThirdPartyIdentity(
  raw: Record<string, unknown> | null | undefined,
): { displayName: string; brands: Array<'gemini' | 'claude' | 'openai'> } | null {
  if (!raw) return null;
  const nested = asObj(raw.quota);
  const rawModels =
    (Array.isArray(raw.models) ? raw.models : null) ?? (Array.isArray(nested?.models) ? nested.models : null) ?? [];
  const candidates: Array<Record<string, unknown>> = [];
  for (const item of rawModels) {
    const obj = asObj(item);
    if (!obj) continue;
    const rawId = String(obj.model_id ?? obj.id ?? obj.name ?? '').trim();
    const displayName = String(obj.display_name ?? obj.displayName ?? '').trim();
    if (isOrchestratorMetaModel(rawId, displayName)) continue;
    const family = String(obj.family ?? '')
      .trim()
      .toLowerCase();
    const hay = `${rawId} ${displayName}`.toLowerCase();
    const isThirdParty =
      family === 'claude' ||
      family === 'openai' ||
      family === '3p' ||
      (!family && /\bclaude\b|\banthropic\b|\bgpt\b|\bopenai\b/.test(hay));
    if (isThirdParty) candidates.push(obj);
  }
  if (candidates.length === 0) return null;
  const active = candidates.filter((m) => {
    const rawId = String(m.model_id ?? m.id ?? m.name ?? '').toLowerCase();
    return m.disabled !== true && !rawId.includes('disabled');
  });
  const effective = active.length > 0 ? active : candidates;
  let hasClaude = false;
  let hasOpenAI = false;
  for (const m of effective) {
    const hay =
      `${String(m.model_id ?? m.id ?? m.name ?? '')} ${String(m.display_name ?? m.displayName ?? '')}`.toLowerCase();
    if (/\bclaude\b|\banthropic\b|\bopus\b|\bsonnet\b|\bhaiku\b/.test(hay)) hasClaude = true;
    if (/\bgpt\b|\bopenai\b|\bchatgpt\b|(?:^|[^a-z0-9])o[1-9]\d*(?:$|[-_\s])/.test(hay)) hasOpenAI = true;
  }
  if (hasClaude && hasOpenAI) return { displayName: 'Claude/GPT', brands: ['claude', 'openai'] };
  if (hasClaude) return { displayName: 'Claude', brands: ['claude'] };
  if (hasOpenAI) return { displayName: 'GPT', brands: ['openai'] };
  return null;
}

export function parseQuotaGroup(
  raw: Record<string, unknown>,
  standbyMode: string | null,
  nowMs: number,
  locale: ResolvedLocale,
  compact: boolean,
): QuotaGroupView | null {
  const key = String(raw.key ?? '').trim();
  const rawDisplay = String(raw.displayName ?? '').trim();
  if (!key && !rawDisplay) return null;
  const resolvedKey = key || rawDisplay.toLowerCase();
  const displayName = rawDisplay
    ? resolvedKey === 'gemini' || resolvedKey === 'claude'
      ? rawDisplay
      : modelDisplayName(rawDisplay)
    : resolvedKey === 'gemini'
      ? 'Gemini'
      : resolvedKey === 'claude'
        ? 'Claude/GPT'
        : resolvedKey === 'argon'
          ? modelDisplayName('gemini-4-argon')
          : resolvedKey === 'carbon'
            ? modelDisplayName('gemini-4-carbon')
            : modelDisplayName(resolvedKey);

  const isStandalone =
    typeof raw.isStandalone === 'boolean' ? raw.isStandalone : resolvedKey !== 'gemini' && resolvedKey !== 'claude';

  if (isStandalone && (isOrchestratorMetaModel(resolvedKey, displayName) || isOrchestratorMetaModel(key, rawDisplay))) {
    return null;
  }

  const availability = String(raw.availability ?? '').trim() || 'available';
  const quotaState = String(raw.quotaState ?? '').trim() || 'not_reported';
  const brands = normalizeBrands(raw.brands, displayName, resolvedKey);
  const rawWindows = Array.isArray(raw.windows) ? raw.windows : [];
  const windows = rawWindows
    .map((w) => asObj(w))
    .filter((w): w is Record<string, unknown> => w !== null)
    .map((w) => parseGroupWindow(w, availability, standbyMode, nowMs, locale, compact));

  const primaryPercentage =
    windows.find((w) => w.percentage !== null && !w.stale)?.percentage ??
    windows.find((w) => w.percentage !== null)?.percentage ??
    null;

  const summaryLabel =
    String(raw.summaryLabel ?? '').trim() ||
    (resolvedKey === 'gemini'
      ? 'Gemini'
      : resolvedKey === 'claude' || resolvedKey === 'claude_gpt'
        ? displayName || 'Claude/GPT'
        : resolvedKey === 'argon'
          ? 'Argon'
          : resolvedKey === 'carbon'
            ? 'Carbon'
            : displayName);

  return {
    key: resolvedKey,
    displayName,
    summaryLabel,
    brands,
    isStandalone,
    availability,
    quotaState,
    windows,
    message: String(raw.message ?? '').trim(),
    primaryPercentage,
  };
}

export function synthCoreWindow(
  rawObj: Record<string, unknown> | null,
  id: string,
  period: string,
  label: string,
  standbyMode: string | null,
  nowMs: number,
  locale: ResolvedLocale,
  compact: boolean,
): QuotaWindowView {
  if (!rawObj) {
    return {
      id,
      period,
      label,
      percentage: null,
      known: false,
      stale: false,
      resetCountdown: '',
      resetTime: null,
      resetText: '',
      placeholder: translate(locale, 'common.unknown'),
      unknownReason: '',
    };
  }
  return parseGroupWindow({ id, period, label, ...rawObj }, 'available', standbyMode, nowMs, locale, compact);
}

/**
 * Mirrors macOS `QuotaContractBuilder.makeStandaloneGroup` for payloads providing
 * legacy `standaloneModels` / `argonStatus` / `carbonStatus` without `quotaGroups`.
 */
export function synthStandaloneGroup(
  raw: Record<string, unknown>,
  defaultKey: string,
  defaultModelName: string,
  standbyMode: string | null,
  nowMs: number,
  locale: ResolvedLocale,
  compact: boolean,
): QuotaGroupView | null {
  const mode = String(raw.mode ?? '')
    .trim()
    .toLowerCase();
  if (mode === 'unified') return null;
  const availability =
    String(raw.availability ?? '')
      .trim()
      .toLowerCase() || 'unknown';
  if (availability === 'disabled') return null;

  const key = String(raw.key ?? raw.id ?? defaultKey).trim() || defaultKey;
  const rawDisplay = String(raw.displayName ?? raw.modelName ?? '').trim();
  const displayName = rawDisplay ? modelDisplayName(rawDisplay) : modelDisplayName(defaultModelName || key);
  if (!key || isOrchestratorMetaModel(key, displayName) || isOrchestratorMetaModel(key, rawDisplay)) {
    return null;
  }

  const quotaState =
    String(raw.quotaState ?? '')
      .trim()
      .toLowerCase() || 'not_reported';
  const remaining = asFraction(raw.remaining);
  const hasKnownFraction = (quotaState === 'known' || quotaState === 'stale') && remaining !== null;
  if (quotaState === 'not_reported' && !hasKnownFraction) {
    return null;
  }

  const period = String(raw.period ?? '').trim() || 'unspecified';
  const win = parseGroupWindow(
    {
      id: period,
      period,
      label: localizedWindowLabel(period, '', locale),
      known: hasKnownFraction,
      remaining: hasKnownFraction ? remaining : null,
      stale: quotaState === 'stale',
      resetCountdown: raw.resetCountdown,
      resetTime: raw.resetTime,
      unknownReason: raw.message,
    },
    availability,
    standbyMode,
    nowMs,
    locale,
    compact,
  );
  const lowKey = key.toLowerCase();
  const summaryLabel = lowKey === 'argon' ? 'Argon' : lowKey === 'carbon' ? 'Carbon' : displayName;

  return {
    key,
    displayName,
    summaryLabel,
    brands: normalizeBrands(raw.brands, displayName, key),
    isStandalone: true,
    availability,
    quotaState,
    windows: [win],
    message: String(raw.message ?? '').trim(),
    primaryPercentage: win.percentage,
  };
}
