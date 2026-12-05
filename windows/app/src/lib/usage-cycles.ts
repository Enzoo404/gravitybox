import type { ResolvedLocale } from './i18n';
import { translate } from './i18n';
import type { QuotaContractView, QuotaWindowView } from './quota';
import type { ModelUsageRaw } from './types';

export interface UsageQuotaCycleOption {
  readonly id: string;
  readonly window: '5h' | 'weekly';
  readonly familyKey: string;
  readonly familyTitle: string;
  readonly menuTitle: string;
  readonly buttonShortTitle: string;
  readonly trendTitle: string;
  readonly subtitle: string;
  readonly metaText: string;
  readonly rangeSummaryText: string;
  readonly countdownText: string;
  readonly startSec: number | null;
  readonly endExclusiveSec: number | null;
  readonly resetTimeIso: string | null;
  readonly isAvailable: boolean;
  readonly targetAccountId: string | null;
  readonly remainingPct: number | null;
  readonly isStale: boolean;
  readonly isExpired: boolean;
  readonly isIdle: boolean;
  readonly includedSubfamilies?: readonly string[];
  readonly excludedSubfamilies?: readonly string[];
}

export type QuotaPoolEstimateStatus =
  | 'ready'
  | 'stale'
  | 'idle'
  | 'unavailable'
  | 'low_sample'
  | 'no_ledger'
  | 'ledger_error';

export interface QuotaPoolEstimate {
  readonly option: UsageQuotaCycleOption;
  readonly status: QuotaPoolEstimateStatus;
  readonly remainingPct: number | null;
  readonly usedPct: number | null;
  readonly poolUsd: number;
  readonly poolTokens: number;
  readonly impliedFullUsd: number | null;
  readonly impliedFullTokens: number | null;
  readonly cacheRatePct: number | null;
  readonly isRough: boolean;
  readonly isPartialPricing: boolean;
  readonly isUnpriced: boolean;
  readonly matchedModelCount: number;
}

const FIVE_HOUR_SEC = 5 * 3600;
const WEEKLY_SEC = 7 * 86_400;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateTime(sec: number): string {
  const d = new Date(sec * 1000);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatTimeOnly(sec: number): string {
  const d = new Date(sec * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatMonthDay(sec: number): string {
  const d = new Date(sec * 1000);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatCountdown(targetMs: number, nowMs: number, locale: ResolvedLocale): string {
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec < 60) {
    return locale === 'en' ? 'Resets soon' : '即将重置';
  }
  const totalMin = Math.floor(diffSec / 60);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (locale === 'en') {
    if (days > 0) return hours > 0 ? `resets in ${days}d ${hours}h` : `resets in ${days}d`;
    if (hours > 0) return mins > 0 ? `resets in ${hours}h ${mins}m` : `resets in ${hours}h`;
    return `resets in ${mins}m`;
  }
  if (days > 0) return hours > 0 ? `${days}天 ${hours}小时后重置` : `${days}天后重置`;
  if (hours > 0) return mins > 0 ? `${hours}小时 ${mins}分后重置` : `${hours}小时后重置`;
  return `${mins}分后重置`;
}

function slugifyPoolKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeFamilyNames(
  key: string,
  rawTitle: string,
  isStandalone = false,
): { key: string; display: string; short: string } {
  const lowKey = key.trim().toLowerCase();
  const lowTitle = rawTitle.trim().toLowerCase();
  if (!isStandalone) {
    if (lowKey === 'gemini' || (lowTitle.includes('gemini') && !lowTitle.includes('argon') && !lowTitle.includes('carbon'))) {
      return { key: 'gemini', display: 'Gemini', short: 'Gemini' };
    }
    if (lowKey === 'claude' || lowKey === 'claude_gpt' || lowTitle.includes('claude') || lowTitle.includes('gpt')) {
      const cleaned = rawTitle.trim();
      const display = !cleaned
        ? 'Claude/GPT'
        : lowTitle.includes('claude') && (lowTitle.includes('gpt') || lowTitle.includes('openai'))
        ? 'Claude/GPT'
        : lowTitle.includes('claude')
        ? 'Claude'
        : lowTitle.includes('gpt') || lowTitle.includes('openai')
        ? 'GPT'
        : cleaned;
      return { key: 'claude', display, short: display === 'GPT' ? 'GPT' : 'Claude' };
    }
  } else {
    if (lowKey === 'gemini') {
      return { key: 'gemini', display: rawTitle.trim() || 'Gemini', short: 'Gemini' };
    }
    if (lowKey === 'claude' || lowKey === 'claude_gpt') {
      return { key: 'claude', display: rawTitle.trim() || 'Claude/GPT', short: 'Claude' };
    }
  }
  const label = rawTitle.trim() || key.trim();
  const resolvedKey = lowKey || slugifyPoolKey(label) || label.toLowerCase();
  return {
    key: resolvedKey,
    display: label,
    short: label.length > 10 ? label.slice(0, 10) : label,
  };
}

interface RawCandidate {
  familyKey: string;
  familyDisplay: string;
  familyShort: string;
  windowKind: '5h' | 'weekly';
  win: QuotaWindowView;
  resetMs: number | null;
  includedSubfamilies: string[];
  excludedSubfamilies: string[];
}

function parseResetMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function isWindowOverdue(win: QuotaWindowView, resetMs: number | null, nowMs: number): boolean {
  if (resetMs !== null && resetMs <= nowMs) return true;
  const cd = (win.resetCountdown || '').trim();
  return cd === '重置时间已过' || cd === '已过' || /overdue/i.test(cd);
}

function unavailableOption(
  windowKind: '5h' | 'weekly',
  expired: boolean,
  targetAccountId: string | null,
  locale: ResolvedLocale,
): UsageQuotaCycleOption {
  const is5h = windowKind === '5h';
  return {
    id: `${expired ? 'expired' : 'unavailable'}:${windowKind}`,
    window: windowKind,
    familyKey: 'all',
    familyTitle: '',
    menuTitle: translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
    buttonShortTitle: translate(locale, is5h ? 'usage.custom.cycle.5h' : 'usage.custom.cycle.weekly'),
    trendTitle: translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
    subtitle: translate(locale, expired ? 'usage.custom.cycle.expired_hint' : 'usage.custom.cycle.unavailable_hint'),
    metaText: translate(locale, expired ? 'usage.custom.cycle.expired_badge' : 'usage.custom.cycle.unavailable_badge'),
    rangeSummaryText: '',
    countdownText: '',
    startSec: null,
    endExclusiveSec: null,
    resetTimeIso: null,
    isAvailable: false,
    targetAccountId,
    remainingPct: null,
    isStale: expired,
    isExpired: expired,
    isIdle: false,
  };
}

function buildWindowOptions(
  windowKind: '5h' | 'weekly',
  durationSec: number,
  candidates: RawCandidate[],
  targetAccountId: string | null,
  locale: ResolvedLocale,
  nowMs: number,
  separateFamilies = false,
): UsageQuotaCycleOption[] {
  const matching = candidates.filter((c) => c.windowKind === windowKind);
  const nowSec = nowMs / 1000;
  const available: Array<{ item: RawCandidate; resetMs: number; startSec: number; endSec: number }> = [];
  const idle: RawCandidate[] = [];
  const expiredItems: RawCandidate[] = [];
  const unavailableItems: RawCandidate[] = [];
  let hasExpired = false;

  for (const item of matching) {
    const overdue = isWindowOverdue(item.win, item.resetMs, nowMs);
    if (item.resetMs !== null) {
      const endSec = Math.round(item.resetMs / 1000);
      const startSec = endSec - durationSec;
      if (item.resetMs > nowMs && !overdue && startSec <= nowSec + 180) {
        available.push({ item, resetMs: item.resetMs, startSec, endSec });
      } else {
        hasExpired = true;
        expiredItems.push(item);
      }
    } else if (overdue) {
      hasExpired = true;
      expiredItems.push(item);
    } else if (item.win.known && item.win.percentage === 100) {
      idle.push(item);
    } else {
      unavailableItems.push(item);
    }
  }

  const is5h = windowKind === '5h';
  if (available.length === 0) {
    if (idle.length > 0 && !separateFamilies) {
      return [
        {
          id: `idle:${windowKind}`,
          window: windowKind,
          familyKey: separateFamilies && idle[0] ? idle[0].familyKey : 'all',
          familyTitle: separateFamilies && idle[0] ? idle[0].familyDisplay : '',
          menuTitle:
            separateFamilies && idle[0]
              ? translate(locale, is5h ? 'usage.custom.cycle.family_5h' : 'usage.custom.cycle.family_weekly', {
                  family: idle[0].familyDisplay,
                })
              : translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
          buttonShortTitle:
            separateFamilies && idle[0]
              ? translate(locale, is5h ? 'usage.custom.cycle.family_5h_short' : 'usage.custom.cycle.family_weekly_short', {
                  family: idle[0].familyShort,
                })
              : translate(locale, is5h ? 'usage.custom.cycle.5h' : 'usage.custom.cycle.weekly'),
          trendTitle: translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
          subtitle: translate(locale, 'usage.custom.cycle.idle_hint'),
          metaText: translate(locale, 'usage.custom.cycle.idle_badge'),
          rangeSummaryText: '',
          countdownText: '',
          startSec: null,
          endExclusiveSec: null,
          resetTimeIso: null,
          isAvailable: false,
          targetAccountId,
          remainingPct: 100,
          isStale: idle.some((x) => x.win.stale),
          isExpired: false,
          isIdle: true,
        },
      ];
    }
    if (!separateFamilies || matching.length === 0) {
      return [unavailableOption(windowKind, hasExpired, targetAccountId, locale)];
    }
  }

  const minEnd = available.length > 0 ? Math.min(...available.map((x) => x.endSec)) : 0;
  const maxEnd = available.length > 0 ? Math.max(...available.map((x) => x.endSec)) : 0;
  const allSynchronized =
    !separateFamilies &&
    available.length > 0 &&
    maxEnd - minEnd <= 60 &&
    idle.length === 0 &&
    expiredItems.length === 0 &&
    unavailableItems.length === 0;

  if (allSynchronized) {
    const first = available[0]!;
    const countdown = formatCountdown(first.resetMs, nowMs, locale);
    const meta = is5h
      ? `${formatTimeOnly(first.startSec)}–${formatTimeOnly(first.endSec)}`
      : `${formatMonthDay(first.startSec)}–${formatMonthDay(first.endSec)}`;
    const pcts = available.map((x) => x.item.win.percentage).filter((p): p is number => typeof p === 'number');
    const lowestPct = pcts.length > 0 ? Math.min(...pcts) : null;
    const subtitle =
      lowestPct !== null
        ? translate(locale, 'usage.custom.cycle.remaining_hint', { pct: lowestPct, countdown })
        : countdown;
    return [
      {
        id: `merged:${windowKind}`,
        window: windowKind,
        familyKey: 'all',
        familyTitle: '',
        menuTitle: translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
        buttonShortTitle: translate(locale, is5h ? 'usage.custom.cycle.5h' : 'usage.custom.cycle.weekly'),
        trendTitle: translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full'),
        subtitle,
        metaText: meta,
        rangeSummaryText: `${formatDateTime(first.startSec)} → ${formatDateTime(first.endSec)}`,
        countdownText: countdown,
        startSec: first.startSec,
        endExclusiveSec: first.endSec,
        resetTimeIso: first.item.win.resetTime,
        isAvailable: true,
        targetAccountId,
        remainingPct: lowestPct,
        isStale: available.some((x) => x.item.win.stale),
        isExpired: false,
        isIdle: false,
      },
    ];
  }

  const rows: UsageQuotaCycleOption[] = [];
  for (const { item, resetMs, startSec, endSec } of available) {
    const countdown = formatCountdown(resetMs, nowMs, locale);
    const meta = is5h
      ? `${formatTimeOnly(startSec)}–${formatTimeOnly(endSec)}`
      : `${formatMonthDay(startSec)}–${formatMonthDay(endSec)}`;
    const subtitle =
      item.win.percentage !== null
        ? translate(locale, 'usage.custom.cycle.remaining_hint', { pct: item.win.percentage, countdown })
        : countdown;
    const baseFull = translate(locale, is5h ? 'usage.custom.cycle.5h_full' : 'usage.custom.cycle.weekly_full');
    rows.push({
      id: `${item.familyKey}:${windowKind}`,
      window: windowKind,
      familyKey: item.familyKey,
      familyTitle: item.familyDisplay,
      menuTitle: translate(locale, is5h ? 'usage.custom.cycle.family_5h' : 'usage.custom.cycle.family_weekly', {
        family: item.familyDisplay,
      }),
      buttonShortTitle: translate(
        locale,
        is5h ? 'usage.custom.cycle.family_5h_short' : 'usage.custom.cycle.family_weekly_short',
        { family: item.familyShort },
      ),
      trendTitle: `${item.familyDisplay} · ${baseFull}`,
      subtitle,
      metaText: meta,
      rangeSummaryText: `${formatDateTime(startSec)} → ${formatDateTime(endSec)}`,
      countdownText: countdown,
      startSec,
      endExclusiveSec: endSec,
      resetTimeIso: item.win.resetTime,
      isAvailable: true,
      targetAccountId,
      remainingPct: item.win.percentage,
      isStale: item.win.stale,
      isExpired: false,
      isIdle: false,
      includedSubfamilies: item.includedSubfamilies,
      excludedSubfamilies: item.excludedSubfamilies,
    });
  }
  for (const item of idle) {
    const menuTitle = translate(locale, is5h ? 'usage.custom.cycle.family_5h' : 'usage.custom.cycle.family_weekly', {
      family: item.familyDisplay,
    });
    rows.push({
      id: `idle:${item.familyKey}:${windowKind}`,
      window: windowKind,
      familyKey: item.familyKey,
      familyTitle: item.familyDisplay,
      menuTitle,
      buttonShortTitle: translate(
        locale,
        is5h ? 'usage.custom.cycle.family_5h_short' : 'usage.custom.cycle.family_weekly_short',
        { family: item.familyShort },
      ),
      trendTitle: menuTitle,
      subtitle: translate(locale, 'usage.custom.cycle.idle_hint'),
      metaText: translate(locale, 'usage.custom.cycle.idle_badge'),
      rangeSummaryText: '',
      countdownText: '',
      startSec: null,
      endExclusiveSec: null,
      resetTimeIso: null,
      isAvailable: false,
      targetAccountId,
      remainingPct: 100,
      isStale: item.win.stale,
      isExpired: false,
      isIdle: true,
      includedSubfamilies: item.includedSubfamilies,
      excludedSubfamilies: item.excludedSubfamilies,
    });
  }
  for (const item of expiredItems) {
    const menuTitle = translate(locale, is5h ? 'usage.custom.cycle.family_5h' : 'usage.custom.cycle.family_weekly', {
      family: item.familyDisplay,
    });
    rows.push({
      id: `expired:${item.familyKey}:${windowKind}`,
      window: windowKind,
      familyKey: item.familyKey,
      familyTitle: item.familyDisplay,
      menuTitle,
      buttonShortTitle: translate(
        locale,
        is5h ? 'usage.custom.cycle.family_5h_short' : 'usage.custom.cycle.family_weekly_short',
        { family: item.familyShort },
      ),
      trendTitle: menuTitle,
      subtitle: translate(locale, 'usage.custom.cycle.expired_hint'),
      metaText: translate(locale, 'usage.custom.cycle.expired_badge'),
      rangeSummaryText: '',
      countdownText: '',
      startSec: null,
      endExclusiveSec: null,
      resetTimeIso: item.win.resetTime,
      isAvailable: false,
      targetAccountId,
      remainingPct: item.win.percentage,
      isStale: true,
      isExpired: true,
      isIdle: false,
      includedSubfamilies: item.includedSubfamilies,
      excludedSubfamilies: item.excludedSubfamilies,
    });
  }
  for (const item of unavailableItems) {
    const menuTitle = translate(locale, is5h ? 'usage.custom.cycle.family_5h' : 'usage.custom.cycle.family_weekly', {
      family: item.familyDisplay,
    });
    rows.push({
      id: `unavailable:${item.familyKey}:${windowKind}`,
      window: windowKind,
      familyKey: item.familyKey,
      familyTitle: item.familyDisplay,
      menuTitle,
      buttonShortTitle: translate(
        locale,
        is5h ? 'usage.custom.cycle.family_5h_short' : 'usage.custom.cycle.family_weekly_short',
        { family: item.familyShort },
      ),
      trendTitle: menuTitle,
      subtitle: translate(locale, 'usage.custom.cycle.unavailable_hint'),
      metaText: translate(locale, 'usage.custom.cycle.unavailable_badge'),
      rangeSummaryText: '',
      countdownText: '',
      startSec: null,
      endExclusiveSec: null,
      resetTimeIso: null,
      isAvailable: false,
      targetAccountId,
      remainingPct: item.win.percentage,
      isStale: item.win.stale,
      isExpired: false,
      isIdle: false,
      includedSubfamilies: item.includedSubfamilies,
      excludedSubfamilies: item.excludedSubfamilies,
    });
  }
  return rows;
}

export function buildQuotaCycleOptions(
  contract: QuotaContractView | null,
  targetAccountId: string | null,
  locale: ResolvedLocale,
  nowMs = Date.now(),
  opts?: { separateFamilies?: boolean },
): UsageQuotaCycleOption[] {
  if (!contract || !contract.hasContract) {
    return [
      unavailableOption('5h', false, targetAccountId, locale),
      unavailableOption('weekly', false, targetAccountId, locale),
    ];
  }

  const standaloneKeys: string[] = [];
  for (const group of contract.displayGroups) {
    if (!group.isStandalone) continue;
    const names = normalizeFamilyNames(group.key, group.displayName, true);
    if (names.key && !standaloneKeys.includes(names.key)) {
      standaloneKeys.push(names.key);
    }
  }

  const includedByCorePool: Record<string, string[]> = { gemini: [], claude: [] };
  if (contract.argonPooledInFamily === 'gemini' || contract.argonPooledInFamily === 'claude') {
    includedByCorePool[contract.argonPooledInFamily]!.push('argon');
  }
  if (contract.carbonPooledInFamily === 'gemini' || contract.carbonPooledInFamily === 'claude') {
    includedByCorePool[contract.carbonPooledInFamily]!.push('carbon');
  }

  const candidates: RawCandidate[] = [];
  const seen = new Set<string>();
  for (const group of contract.displayGroups) {
    const names = normalizeFamilyNames(group.key, group.displayName, group.isStandalone);
    const includedSubfamilies = !group.isStandalone ? [...(includedByCorePool[names.key] ?? [])] : [];
    const excludedSubfamilies = !group.isStandalone
      ? standaloneKeys.filter((sk) => !includedSubfamilies.includes(sk))
      : standaloneKeys.filter((sk) => sk !== names.key && (sk.length > names.key.length || sk.includes(names.key)));
    for (const win of group.windows) {
      const norm = win.period.trim().toLowerCase();
      const windowKind: '5h' | 'weekly' | null =
        norm === '5h' || norm === 'fivehour' || norm === 'five_hour'
          ? '5h'
          : norm === 'weekly' || norm === 'week'
          ? 'weekly'
          : null;
      if (!windowKind) continue;
      const dedupKey = `${names.key}|${windowKind}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      candidates.push({
        familyKey: names.key,
        familyDisplay: names.display,
        familyShort: names.short,
        windowKind,
        win,
        resetMs: parseResetMs(win.resetTime),
        includedSubfamilies,
        excludedSubfamilies,
      });
    }
  }

  const separateFamilies = opts?.separateFamilies === true;
  return [
    ...buildWindowOptions('5h', FIVE_HOUR_SEC, candidates, targetAccountId, locale, nowMs, separateFamilies),
    ...buildWindowOptions('weekly', WEEKLY_SEC, candidates, targetAccountId, locale, nowMs, separateFamilies),
  ];
}

const CLAUDE_POOL_OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/;
const ORCHESTRATOR_META_RE = /(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])/;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[-_\s]*[0-9]+(?:\.[0-9]+)?[-_\s]+([a-z0-9][a-z0-9-]*)$/;
const GENERIC_GEMINI_TIER_TOKENS = new Set([
  'pro',
  'flash',
  'ultra',
  'nano',
  'lite',
  'default',
  'exp',
  'preview',
  'trial',
  'high',
  'low',
  'medium',
  'minimal',
  'max',
  'thinking',
]);

function matchesWordBoundedToken(token: string, haystack: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(haystack);
}

function matchesStandalonePoolToken(poolKey: string, haystack: string, compactHaystack: string): boolean {
  const fk = poolKey.trim().toLowerCase();
  if (!fk) return false;
  if (matchesWordBoundedToken(fk, haystack)) return true;
  const spacedFk = fk.replace(/[-_]+/g, ' ');
  if (spacedFk !== fk && matchesWordBoundedToken(spacedFk, haystack)) return true;
  const match = fk.match(GEMINI_VERSIONED_CODENAME_RE);
  if (match && match[1]) {
    const codename = match[1].trim();
    const codenameTokens = codename.split(/[-\s]+/).filter(Boolean);
    if (
      codename.length >= 3 &&
      codenameTokens.length > 0 &&
      !codenameTokens.every((tok) => GENERIC_GEMINI_TIER_TOKENS.has(tok))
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
 * Pure model-to-quota-pool matcher matching macOS Swift implementation 1:1.
 */
export function modelMatchesQuotaPool(
  familyKey: string,
  modelName: string,
  modelId?: string,
  poolHints?: {
    includedSubfamilies?: readonly string[];
    excludedSubfamilies?: readonly string[];
  },
): boolean {
  const haystack = `${modelName ?? ''} ${modelId ?? ''}`.toLowerCase();
  if (!haystack.trim()) return false;
  if (ORCHESTRATOR_META_RE.test(haystack)) return false;

  const fk = familyKey.trim().toLowerCase();
  if (!fk || fk === 'all') return true;

  const compactHaystack = haystack.replace(/[^a-z0-9]+/g, '');
  const included = poolHints?.includedSubfamilies ?? [];
  const excluded = poolHints?.excludedSubfamilies ?? [];

  for (const sub of excluded) {
    if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) return false;
  }
  for (const sub of included) {
    if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) return true;
  }

  if (fk === 'gemini') {
    return (
      haystack.includes('gemini') &&
      !haystack.includes('argon') &&
      !haystack.includes('carbon') &&
      !haystack.includes('claude') &&
      !haystack.includes('gpt') &&
      !haystack.includes('openai')
    );
  }

  if (fk === 'claude') {
    return (
      haystack.includes('claude') ||
      haystack.includes('sonnet') ||
      haystack.includes('opus') ||
      haystack.includes('haiku') ||
      haystack.includes('gpt') ||
      haystack.includes('openai') ||
      CLAUDE_POOL_OPENAI_O_SERIES_RE.test(haystack)
    );
  }

  return matchesStandalonePoolToken(fk, haystack, compactHaystack);
}

/**
 * Pure quota pool 100% equivalence estimator matching macOS Swift 4-guardrail pipeline 1:1:
 * stale/expired -> idle (isIdle or remaining >= 100) -> unavailable -> usedPct < 5 (low_sample)
 * -> ledger_error -> poolTokens <= 0 (no_ledger) -> ready.
 */
export function evaluateQuotaPoolEquivalence(
  option: UsageQuotaCycleOption,
  models: ModelUsageRaw[],
  ledgerFailed = false,
  forceUnavailable = false,
): QuotaPoolEstimate {
  const remainingPct =
    option.remainingPct !== null && Number.isFinite(option.remainingPct)
      ? Math.min(100, Math.max(0, Math.round(option.remainingPct)))
      : null;
  const usedPct = remainingPct !== null ? Math.min(100, Math.max(0, 100 - remainingPct)) : null;

  const baseEmpty = (status: QuotaPoolEstimateStatus): QuotaPoolEstimate => ({
    option,
    status,
    remainingPct,
    usedPct,
    poolUsd: 0,
    poolTokens: 0,
    impliedFullUsd: null,
    impliedFullTokens: null,
    cacheRatePct: null,
    isRough: false,
    isPartialPricing: false,
    isUnpriced: false,
    matchedModelCount: 0,
  });

  if (forceUnavailable) {
    return {
      ...baseEmpty('unavailable'),
      remainingPct: 0,
      usedPct: 0,
    };
  }
  if (option.isStale || option.isExpired) {
    return baseEmpty('stale');
  }
  if (option.isIdle || (remainingPct !== null && remainingPct >= 100)) {
    return {
      ...baseEmpty('idle'),
      remainingPct: 100,
      usedPct: 0,
    };
  }
  if (
    !option.isAvailable ||
    option.startSec === null ||
    option.endExclusiveSec === null ||
    option.endExclusiveSec <= option.startSec ||
    remainingPct === null ||
    usedPct === null
  ) {
    return baseEmpty('unavailable');
  }

  if (usedPct < 5) {
    return {
      ...baseEmpty('low_sample'),
      remainingPct,
      usedPct,
    };
  }

  if (ledgerFailed) {
    return baseEmpty('ledger_error');
  }

  let poolUsd = 0;
  let poolTokens = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let unpricedTokens = 0;
  let anyPriced = false;
  let anyUnpriced = false;
  let matchedModelCount = 0;

  for (const m of models) {
    const modelName = String(m.model ?? '').trim();
    const modelId = String(m.modelId ?? m.model_id ?? m.pricingKey ?? '').trim();
    if (
      !modelMatchesQuotaPool(option.familyKey, modelName, modelId, {
        includedSubfamilies: option.includedSubfamilies,
        excludedSubfamilies: option.excludedSubfamilies,
      })
    ) {
      continue;
    }

    const total = Math.max(0, Number(m.totalTokens ?? m.total_tokens ?? 0) || 0);
    const prompt = Math.max(0, Number(m.promptTokens ?? m.input_tokens ?? m.inputTokens ?? 0) || 0);
    const cached = Math.max(0, Number(m.cachedTokens ?? m.cached_tokens ?? m.cacheReadTokens ?? m.cache_read_tokens ?? 0) || 0);
    const cacheWrite = Math.max(0, Number(m.cacheWriteTokens ?? m.cache_write_tokens ?? 0) || 0);
    const usd = Math.max(0, Number(m.estimatedUsd ?? m.estimated_usd ?? 0) || 0);
    const unpriced = Math.max(0, Number(m.unpricedTokens ?? m.unpriced_tokens ?? 0) || 0);

    if (total <= 0 && usd <= 0) continue;

    matchedModelCount += 1;
    poolTokens += total;
    promptTokens += prompt;
    cachedTokens += cached;
    cacheWriteTokens += cacheWrite;
    poolUsd += usd;

    const pricingStatus = String(m.pricingStatus ?? m.pricing_status ?? '').trim().toLowerCase();
    const itemPartial = m.partiallyPriced === true || m.partially_priced === true || pricingStatus === 'partial';
    const isExplicitUnpriced = m.priced === false || pricingStatus === 'unpriced';
    const itemPriced =
      m.priced ?? (!isExplicitUnpriced && (usd > 0 || (unpriced === 0 && total > 0)));
    if (itemPartial) {
      anyPriced = true;
      anyUnpriced = true;
      unpricedTokens += unpriced > 0 ? unpriced : 0;
    } else if (itemPriced && !isExplicitUnpriced) {
      anyPriced = true;
      if (unpriced > 0) {
        anyUnpriced = true;
        unpricedTokens += unpriced;
      }
    } else {
      anyUnpriced = true;
      unpricedTokens += unpriced > 0 ? unpriced : total;
    }
  }

  const cacheDenom = promptTokens + cachedTokens + cacheWriteTokens;
  const cacheRatePct = cacheDenom > 0 ? Math.min(100, Math.max(0, Math.round((cachedTokens / cacheDenom) * 100))) : null;

  if (poolTokens <= 0) {
    return {
      option,
      status: 'no_ledger',
      remainingPct,
      usedPct,
      poolUsd: 0,
      poolTokens: 0,
      impliedFullUsd: null,
      impliedFullTokens: null,
      cacheRatePct: null,
      isRough: false,
      isPartialPricing: false,
      isUnpriced: false,
      matchedModelCount: 0,
    };
  }

  const ratio = usedPct / 100;
  const isUnpriced = !anyPriced && poolUsd <= 0;
  const isPartialPricing = !isUnpriced && (anyUnpriced || unpricedTokens > 0);
  const impliedFullUsd = isUnpriced ? null : poolUsd / ratio;
  const impliedFullTokens = Math.round(poolTokens / ratio);
  const isRough = usedPct < 15;

  return {
    option,
    status: 'ready',
    remainingPct,
    usedPct,
    poolUsd,
    poolTokens,
    impliedFullUsd,
    impliedFullTokens,
    cacheRatePct,
    isRough,
    isPartialPricing,
    isUnpriced,
    matchedModelCount,
  };
}
