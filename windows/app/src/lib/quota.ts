import { translate, type ResolvedLocale } from './i18n';
import {
  inferredBrands,
  localizeCountdown,
  modelDisplayName,
} from './format';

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
}

const ORCHESTRATOR_RE = /^orchestrator(?:[-_].+|\s*\([^)]*\)|\s+.+)?$/i;

function isOrchestratorMetaModel(id?: string, displayName?: string): boolean {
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

function asObj(v: unknown): Record<string, unknown> | null {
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

function normalizeBrands(rawBrands: unknown, fallbackTitle: string, key: string): Array<'gemini' | 'claude' | 'openai'> {
  const out: Array<'gemini' | 'claude' | 'openai'> = [];
  if (Array.isArray(rawBrands)) {
    for (const b of rawBrands) {
      const low = String(b ?? '').trim().toLowerCase();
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

function parseGroupWindow(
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
  const isStandbySnapshot =
    standbyMode === 'snapshot_cooling' || standbyMode === 'snapshot_cooldown_elapsed';
  const overdueReset =
    (resetDate !== null && resetDate.getTime() <= nowMs) ||
    ['重置时间已过', '已过'].includes(resetCountdown.trim()) ||
    /overdue/i.test(resetCountdown);
  const effectiveStale = stale || (!isStandbySnapshot && overdueReset);
  const resetText = buildResetText(percentage, effectiveStale, resetCountdown, resetTime, standbyMode, nowMs, locale, compact);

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

function inferThirdPartyIdentity(
  raw: Record<string, unknown> | null | undefined,
): { displayName: string; brands: Array<'gemini' | 'claude' | 'openai'> } | null {
  if (!raw) return null;
  const nested = asObj(raw.quota);
  const rawModels = (Array.isArray(raw.models) ? raw.models : null) ??
    (Array.isArray(nested?.models) ? nested.models : null) ??
    [];
  const candidates: Array<Record<string, unknown>> = [];
  for (const item of rawModels) {
    const obj = asObj(item);
    if (!obj) continue;
    const rawId = String(obj.model_id ?? obj.id ?? obj.name ?? '').trim();
    const displayName = String(obj.display_name ?? obj.displayName ?? '').trim();
    if (isOrchestratorMetaModel(rawId, displayName)) continue;
    const family = String(obj.family ?? '').trim().toLowerCase();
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
    const hay = `${String(m.model_id ?? m.id ?? m.name ?? '')} ${String(m.display_name ?? m.displayName ?? '')}`.toLowerCase();
    if (/\bclaude\b|\banthropic\b|\bopus\b|\bsonnet\b|\bhaiku\b/.test(hay)) hasClaude = true;
    if (/\bgpt\b|\bopenai\b|\bchatgpt\b|(?:^|[^a-z0-9])o[1-9]\d*(?:$|[-_\s])/.test(hay)) hasOpenAI = true;
  }
  if (hasClaude && hasOpenAI) return { displayName: 'Claude/GPT', brands: ['claude', 'openai'] };
  if (hasClaude) return { displayName: 'Claude', brands: ['claude'] };
  if (hasOpenAI) return { displayName: 'GPT', brands: ['openai'] };
  return null;
}

function resolveThirdPartyPoolTitleOrNull(
  activeAccount: Record<string, unknown> | null | undefined,
  locale: ResolvedLocale,
): string | null {
  if (!activeAccount) return null;
  const contract = parseQuotaContract(activeAccount, locale);
  const grp = contract.displayGroups.find((g) => {
    const k = g.key.toLowerCase();
    return k === 'claude' || k === 'claude_gpt';
  });
  if (grp?.displayName) return grp.displayName;
  const inferred = inferThirdPartyIdentity(activeAccount);
  return inferred?.displayName ?? null;
}

export function thirdPartyPoolTitle(
  activeAccount: Record<string, unknown> | null | undefined,
  locale: ResolvedLocale,
): string {
  return resolveThirdPartyPoolTitleOrNull(activeAccount, locale) ?? 'Claude/GPT';
}

function parseQuotaGroup(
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
    ? (resolvedKey === 'gemini' || resolvedKey === 'claude' ? rawDisplay : modelDisplayName(rawDisplay))
    : resolvedKey === 'gemini'
    ? 'Gemini'
    : resolvedKey === 'claude'
    ? 'Claude/GPT'
    : resolvedKey === 'argon'
    ? modelDisplayName('gemini-4-argon')
    : resolvedKey === 'carbon'
    ? modelDisplayName('gemini-4-carbon')
    : modelDisplayName(resolvedKey);

  const isStandalone = typeof raw.isStandalone === 'boolean'
    ? raw.isStandalone
    : resolvedKey !== 'gemini' && resolvedKey !== 'claude';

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

function synthCoreWindow(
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

export function parseQuotaContract(
  raw: Record<string, unknown> | null | undefined,
  locale: ResolvedLocale,
  options: { compact?: boolean; nowMs?: number } = {},
): QuotaContractView {
  const nowMs = options.nowMs ?? Date.now();
  const compact = options.compact === true;
  if (!raw) {
    return {
      hasContract: false,
      displayGroups: [],
      coreGroups: [],
      standaloneGroups: [],
      quotaWarnings: [],
      refreshComplete: null,
      refreshMessage: '',
      standbyMode: null,
    };
  }

  const nested = asObj(raw.quota);
  const standbyObj = asObj(raw.standbyRefreshStatus);
  const standbyMode = String(standbyObj?.mode ?? '').trim() || null;

  const quotaGroupsRaw = (Array.isArray(raw.quotaGroups) ? raw.quotaGroups : null) ??
    (Array.isArray(nested?.quotaGroups) ? nested.quotaGroups : null);

  let displayGroups: QuotaGroupView[] = [];
  if (quotaGroupsRaw) {
    displayGroups = quotaGroupsRaw
      .map((g) => asObj(g))
      .filter((g): g is Record<string, unknown> => g !== null)
      .map((g) => parseQuotaGroup(g, standbyMode, nowMs, locale, compact))
      .filter((g): g is QuotaGroupView => g !== null);
  }

  const familyWindows = asObj(raw.familyWindows) ?? asObj(nested?.familyWindows);
  if (displayGroups.length === 0 && familyWindows) {
    const gem = asObj(familyWindows.gemini);
    const cla = asObj(familyWindows.claude);
    if (gem) {
      const w5 = synthCoreWindow(asObj(gem.fiveHour), '5h', '5h', translate(locale, 'common.period.5h'), standbyMode, nowMs, locale, compact);
      const ww = synthCoreWindow(asObj(gem.weekly), 'weekly', 'weekly', translate(locale, 'common.period.weekly'), standbyMode, nowMs, locale, compact);
      displayGroups.push({
        key: 'gemini',
        displayName: 'Gemini',
        summaryLabel: 'Gemini',
        brands: ['gemini'],
        isStandalone: false,
        availability: w5.known || ww.known ? 'available' : 'unknown',
        quotaState: w5.known || ww.known ? 'known' : 'not_reported',
        windows: [w5, ww],
        message: '',
        primaryPercentage: w5.percentage ?? ww.percentage,
      });
    }
    if (cla) {
      const thirdParty = inferThirdPartyIdentity(raw) ?? { displayName: 'Claude/GPT', brands: ['claude', 'openai'] as Array<'gemini' | 'claude' | 'openai'> };
      const w5 = synthCoreWindow(asObj(cla.fiveHour), '5h', '5h', translate(locale, 'common.period.5h'), standbyMode, nowMs, locale, compact);
      const ww = synthCoreWindow(asObj(cla.weekly), 'weekly', 'weekly', translate(locale, 'common.period.weekly'), standbyMode, nowMs, locale, compact);
      displayGroups.push({
        key: 'claude',
        displayName: thirdParty.displayName,
        summaryLabel: thirdParty.displayName,
        brands: thirdParty.brands,
        isStandalone: false,
        availability: w5.known || ww.known ? 'available' : 'unknown',
        quotaState: w5.known || ww.known ? 'known' : 'not_reported',
        windows: [w5, ww],
        message: '',
        primaryPercentage: w5.percentage ?? ww.percentage,
      });
    }
  }

  const coreGroups = displayGroups.filter((g) => !g.isStandalone);
  const standaloneGroups = displayGroups.filter(
    (g) =>
      g.isStandalone &&
      g.availability !== 'disabled' &&
      !(g.quotaState === 'not_reported' && g.primaryPercentage === null),
  );

  const rawWarnings = (Array.isArray(raw.quotaWarnings) ? raw.quotaWarnings : null) ??
    (Array.isArray(nested?.quotaWarnings) ? nested.quotaWarnings : []);
  const quotaWarnings = rawWarnings.map((w) => String(w ?? '').trim()).filter(Boolean);

  const refreshState = asObj(raw.refreshState) ?? asObj(nested?.refreshState);
  const refreshComplete = typeof refreshState?.complete === 'boolean' ? refreshState.complete : null;
  const refreshMessage = String(refreshState?.error ?? refreshState?.message ?? '').trim();

  const argonObj = asObj(raw.argonStatus) ?? asObj(nested?.argonStatus);
  const carbonObj = asObj(raw.carbonStatus) ?? asObj(nested?.carbonStatus);
  const argonPooledInFamily =
    String(argonObj?.mode ?? '').trim().toLowerCase() === 'unified'
      ? String(argonObj?.pooledInFamily ?? '').trim().toLowerCase() || null
      : null;
  const carbonPooledInFamily =
    String(carbonObj?.mode ?? '').trim().toLowerCase() === 'unified'
      ? String(carbonObj?.pooledInFamily ?? '').trim().toLowerCase() || null
      : null;

  return {
    hasContract: displayGroups.length > 0 || familyWindows !== null,
    displayGroups: [...coreGroups, ...standaloneGroups],
    coreGroups,
    standaloneGroups,
    quotaWarnings,
    refreshComplete,
    refreshMessage,
    standbyMode,
    argonPooledInFamily,
    carbonPooledInFamily,
  };
}

export function formatBarTitleParts(
  group: QuotaGroupView,
  win: QuotaWindowView,
): { modelName: string; periodLabel: string | null } {
  const name = group.displayName || group.summaryLabel || group.key;
  if (!group.isStandalone) {
    return { modelName: name, periodLabel: win.label || null };
  }
  if (group.windows.length > 1 || win.percentage !== null || group.quotaState === 'known' || group.quotaState === 'stale') {
    const p = win.period.toLowerCase();
    if (['weekly', '5h', 'fivehour', 'daily', '24h', 'day'].includes(p)) {
      return { modelName: name, periodLabel: win.label || null };
    }
  }
  return { modelName: name, periodLabel: null };
}

export function compactPeriodBadge(period: string, locale: ResolvedLocale): string | null {
  switch (period.trim().toLowerCase()) {
    case '5h':
    case 'fivehour':
      return '5h';
    case 'weekly':
      return locale === 'en' ? 'Weekly' : '周';
    case 'daily':
    case '24h':
    case 'day':
      return locale === 'en' ? '24h' : '日';
    default:
      return null;
  }
}

export function selectTightestQuotaWindow(grp: QuotaGroupView): QuotaWindowView | null {
  const freshKnown = grp.windows.filter((w) => w.percentage !== null && !w.stale);
  const pool = freshKnown.length > 0 ? freshKnown : grp.windows.filter((w) => w.percentage !== null);
  if (pool.length === 0) return null;
  return pool.reduce((best, cur) => ((cur.percentage ?? 101) < (best.percentage ?? 101) ? cur : best));
}

export function formatCollapsedQuotaSummary(contract: QuotaContractView, locale: ResolvedLocale): string {
  const parts: string[] = [];
  let hasOtherStale = false;
  for (const grp of contract.displayGroups) {
    const tightest = selectTightestQuotaWindow(grp);
    if (tightest && tightest.percentage !== null) {
      const label = grp.summaryLabel || grp.displayName;
      const periodBadge = compactPeriodBadge(tightest.period, locale);
      const periodPart = periodBadge ? ` ${periodBadge}` : '';
      const staleSuffix = tightest.stale ? ` (${translate(locale, 'quota.stale')})` : '';
      if (!tightest.stale && grp.windows.some((w) => w.id !== tightest.id && w.stale)) {
        hasOtherStale = true;
      }
      parts.push(`${label}${periodPart} ${tightest.percentage}%${staleSuffix}`);
    }
  }
  if (parts.length === 0) return translate(locale, 'accounts.collapsed_pending');
  if (hasOtherStale) {
    parts.push(locale === 'en' ? 'Other window stale' : '另有周期已过期');
  }
  return '· ' + parts.join(' · ');
}

export interface MonitoredScopeChoice {
  key: string;
  title: string;
}

export function normalizeMonitoredAlias(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case '':
    case 'all':
      return 'all';
    case 'gemini_all':
      return 'gemini_all';
    case 'gemini':
      return 'gemini';
    case 'claude':
    case '3p':
    case 'claude/gpt':
      return 'claude';
    case 'argon':
    case 'gemini argon':
    case 'gemini 4 argon':
    case 'gemini-4-argon':
      return 'argon';
    case 'carbon':
    case 'gemini carbon':
    case 'gemini 4 carbon':
    case 'gemini-4-carbon':
      return 'carbon';
    default:
      return trimmed;
  }
}

export function monitoredScopeChoices(
  locale: ResolvedLocale,
  activeAccount?: Record<string, unknown> | null,
  currentRawValue?: string,
): MonitoredScopeChoice[] {
  const contract = activeAccount ? parseQuotaContract(activeAccount, locale) : null;
  const standalones: Array<{ key: string; title: string; isGemini: boolean }> = [];
  const seenStandalone = new Set<string>();

  const pushStandalone = (rawKey: string, rawTitle: string) => {
    const key = rawKey.trim();
    const title = (rawTitle || modelDisplayName(key)).trim();
    const low = key.toLowerCase();
    if (!low || low === 'gemini' || low === 'claude' || seenStandalone.has(low)) return;
    if (isOrchestratorMetaModel(key, title)) return;
    seenStandalone.add(low);
    const brands = inferredBrands(`${key} ${title}`);
    standalones.push({
      key,
      title,
      isGemini: brands.includes('gemini') || low === 'argon' || low === 'carbon',
    });
  };

  if (contract && contract.hasContract) {
    for (const grp of contract.standaloneGroups) {
      pushStandalone(grp.key, grp.displayName || grp.key);
    }
    const rawStandalones = Array.isArray(activeAccount?.standaloneModels)
      ? activeAccount.standaloneModels
      : [];
    for (const item of rawStandalones) {
      const obj = asObj(item);
      if (!obj) continue;
      if (String(obj.availability ?? '').trim().toLowerCase() === 'disabled') continue;
      const k = String(obj.key ?? obj.id ?? '').trim();
      const name = String(obj.displayName ?? obj.modelName ?? '').trim();
      if (k) pushStandalone(k, name);
    }
    const argonObj = asObj(activeAccount?.argonStatus);
    if (
      argonObj &&
      String(argonObj.availability ?? '').trim().toLowerCase() !== 'disabled' &&
      String(argonObj.mode ?? '').trim().toLowerCase() !== 'unified'
    ) {
      pushStandalone('argon', String(argonObj.modelName ?? modelDisplayName('gemini-4-argon')));
    }
    const carbonObj = asObj(activeAccount?.carbonStatus);
    if (
      carbonObj &&
      String(carbonObj.availability ?? '').trim().toLowerCase() !== 'disabled' &&
      String(carbonObj.mode ?? '').trim().toLowerCase() !== 'unified'
    ) {
      pushStandalone('carbon', String(carbonObj.modelName ?? modelDisplayName('gemini-4-carbon')));
    }
  } else {
    pushStandalone('argon', modelDisplayName('gemini-4-argon'));
    pushStandalone('carbon', modelDisplayName('gemini-4-carbon'));
  }

  const hasStandalonePool = standalones.length > 0;
  const geminiStandalones = standalones.filter((s) => s.isGemini);
  const hasGeminiStandalonePool = geminiStandalones.length > 0;
  const hasOnlyArgonStandalone =
    geminiStandalones.length === 1 && geminiStandalones[0].key.toLowerCase() === 'argon';

  const choices: MonitoredScopeChoice[] = [
    {
      key: 'all',
      title: translate(
        locale,
        hasStandalonePool
          ? 'accounts.smart_switch.monitored.all_core'
          : 'accounts.smart_switch.monitored.all_available',
      ),
    },
  ];

  if (hasGeminiStandalonePool || !contract?.hasContract) {
    choices.push({
      key: 'gemini_all',
      title: translate(
        locale,
        hasOnlyArgonStandalone
          ? 'accounts.smart_switch.monitored.gemini_all_argon'
          : 'accounts.smart_switch.monitored.gemini_all',
      ),
    });
  }

  choices.push({
    key: 'gemini',
    title: hasGeminiStandalonePool
      ? translate(locale, 'accounts.smart_switch.monitored.gemini_base')
      : 'Gemini',
  });
  choices.push({ key: 'claude', title: thirdPartyPoolTitle(activeAccount, locale) });

  const seenKeys = new Set(choices.map((c) => c.key.toLowerCase()));
  const seenTitles = new Set(choices.map((c) => c.title.toLowerCase()));
  for (const s of standalones) {
    const kl = s.key.toLowerCase();
    const tl = s.title.toLowerCase();
    if (seenKeys.has(kl) || seenTitles.has(tl)) continue;
    seenKeys.add(kl);
    seenTitles.add(tl);
    choices.push({ key: s.key, title: s.title });
  }

  // Preserve unknown saved monitored_model value so opening & saving won't drop it
  const normalizedRaw = normalizeMonitoredAlias(currentRawValue);
  if (normalizedRaw && !seenKeys.has(normalizedRaw.toLowerCase())) {
    choices.push({
      key: normalizedRaw,
      title: monitoredModelDisplayName(normalizedRaw, locale, activeAccount ? [activeAccount] : []),
    });
  }

  return choices;
}

export function monitoredModelDisplayName(
  raw: string | undefined | null,
  locale: ResolvedLocale,
  accounts: Array<Record<string, unknown>> = [],
): string {
  const key = normalizeMonitoredAlias(raw).toLowerCase();
  if (key === 'all' || !key) return translate(locale, 'accounts.smart_switch.monitored.all_core');
  if (key === 'gemini_all') return translate(locale, 'accounts.smart_switch.monitored.gemini_all');
  if (key === 'gemini') return translate(locale, 'accounts.smart_switch.monitored.gemini_base');
  if (key === 'claude') {
    for (const acc of accounts) {
      const resolved = resolveThirdPartyPoolTitleOrNull(acc, locale);
      if (resolved) return resolved;
    }
    return 'Claude/GPT';
  }
  if (key === 'argon') return modelDisplayName('gemini-4-argon');
  if (key === 'carbon') return modelDisplayName('gemini-4-carbon');
  for (const acc of accounts) {
    const matched = parseQuotaContract(acc, locale).standaloneGroups.find(
      (g) => g.key.toLowerCase() === key || g.displayName.toLowerCase() === key,
    );
    if (matched) return matched.displayName;
  }
  return modelDisplayName(raw ?? '');
}

export function monitoredScopeSubtitle(
  key: string,
  locale: ResolvedLocale,
  activeAccount?: Record<string, unknown> | null,
): string {
  const k = normalizeMonitoredAlias(key).toLowerCase();
  if (k === 'all' || !k) return translate(locale, 'policy.row.monitored.sub.dyn_all');
  if (k === 'gemini_all') return translate(locale, 'policy.row.monitored.sub.dyn_gemini_all');
  if (k === 'gemini') return translate(locale, 'policy.row.monitored.sub.dyn_gemini_base');
  if (k === 'claude') return translate(locale, 'policy.row.monitored.sub.claude', { pool: thirdPartyPoolTitle(activeAccount, locale) });
  if (k === 'argon') return translate(locale, 'policy.row.monitored.sub.pro_argon');
  if (k === 'carbon') {
    return translate(locale, 'policy.row.monitored.sub.standalone', { model: monitoredModelDisplayName('carbon', locale, activeAccount ? [activeAccount] : []) });
  }
  const title = monitoredModelDisplayName(key, locale, activeAccount ? [activeAccount] : []);
  return translate(locale, 'policy.row.monitored.sub.standalone', { model: title });
}
