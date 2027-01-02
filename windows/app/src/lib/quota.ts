import { translate, type ResolvedLocale } from './i18n';
import { inferredBrands, modelDisplayName } from './format';
import {
  asObj,
  inferThirdPartyIdentity,
  isOrchestratorMetaModel,
  parseQuotaGroup,
  synthCoreWindow,
  synthStandaloneGroup,
  type QuotaContractView,
  type QuotaGroupView,
  type QuotaWindowView,
} from './quota-contract';

export {
  formatLocalCountdown,
  localizedWindowLabel,
  parseResetDate,
  type QuotaContractView,
  type QuotaGroupView,
  type QuotaWindowView,
} from './quota-contract';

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
  const rawStandbyMode = String(standbyObj?.mode ?? '').trim();
  const activeRemoteIds = Array.isArray(raw.activeRemoteEnvIds)
    ? raw.activeRemoteEnvIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const sourceEnvId = String(raw.quotaSourceEnvironmentId ?? '').trim();
  const hasRemoteSource = activeRemoteIds.length > 0 || (sourceEnvId.length > 0 && sourceEnvId !== 'local');
  const standbyMode = rawStandbyMode && !hasRemoteSource ? rawStandbyMode : null;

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
  const argonObj = asObj(raw.argonStatus) ?? asObj(nested?.argonStatus);
  const carbonObj = asObj(raw.carbonStatus) ?? asObj(nested?.carbonStatus);
  const rawStandaloneModels = (Array.isArray(raw.standaloneModels) ? raw.standaloneModels : null) ??
    (Array.isArray(nested?.standaloneModels) ? nested.standaloneModels : null);

  if (displayGroups.length === 0) {
    if (familyWindows) {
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

    // Mirror macOS QuotaContractBuilder: synthesize standalone groups from legacy standaloneModels / argonStatus / carbonStatus.
    const seenStandaloneKeys = new Set<string>();
    const pushLegacyStandalone = (
      item: Record<string, unknown> | null,
      defaultKey: string,
      defaultModelName: string,
    ) => {
      if (!item) return;
      const grp = synthStandaloneGroup(item, defaultKey, defaultModelName, standbyMode, nowMs, locale, compact);
      if (!grp) return;
      const lowKey = grp.key.toLowerCase();
      if (seenStandaloneKeys.has(lowKey)) return;
      seenStandaloneKeys.add(lowKey);
      displayGroups.push(grp);
    };
    if (rawStandaloneModels) {
      for (const entry of rawStandaloneModels) {
        const obj = asObj(entry);
        if (!obj) continue;
        const k = String(obj.key ?? obj.id ?? '').trim() || 'other';
        pushLegacyStandalone(obj, k, k);
      }
    }
    pushLegacyStandalone(argonObj, 'argon', modelDisplayName('gemini-4-argon'));
    pushLegacyStandalone(carbonObj, 'carbon', modelDisplayName('gemini-4-carbon'));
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

  const argonPooledInFamily =
    String(argonObj?.mode ?? '').trim().toLowerCase() === 'unified'
      ? String(argonObj?.pooledInFamily ?? '').trim().toLowerCase() || null
      : null;
  const carbonPooledInFamily =
    String(carbonObj?.mode ?? '').trim().toLowerCase() === 'unified'
      ? String(carbonObj?.pooledInFamily ?? '').trim().toLowerCase() || null
      : null;

  const argonMessage = String(argonObj?.message ?? '').trim() || undefined;
  const carbonMessage = String(carbonObj?.message ?? '').trim() || undefined;

  return {
    hasContract: displayGroups.length > 0 || familyWindows !== null || argonObj !== null || carbonObj !== null,
    displayGroups: [...coreGroups, ...standaloneGroups],
    coreGroups,
    standaloneGroups,
    quotaWarnings,
    refreshComplete,
    refreshMessage,
    standbyMode,
    argonPooledInFamily,
    carbonPooledInFamily,
    argonMessage,
    carbonMessage,
  };
}

function stripQuotaWarningPrefix(raw: string): string {
  const trimmed = raw.trim();
  const sepIdx = trimmed.indexOf(': ');
  if (sepIdx >= 0) {
    return trimmed.slice(sepIdx + 2).trim();
  }
  return trimmed.replace(/^[A-Z0-9_]+(?::[A-Za-z0-9_.-]+)*:\s*/, '').trim();
}

export function formatQuotaWarningSummary(
  contract: QuotaContractView,
  locale: ResolvedLocale,
  excluding: ReadonlyArray<string | null | undefined> = [],
  options?: { suppressCarriedGroups?: boolean },
): string {
  const suppressCarriedGroups = options?.suppressCarriedGroups === true;
  const normalizedExcluding = excluding
    .map((item) => stripQuotaWarningPrefix(String(item ?? '')))
    .filter(Boolean);
  const excludeSet = new Set(normalizedExcluding);
  const argonMsg = (contract.argonMessage ?? '').trim();
  const carbonMsg = (contract.carbonMessage ?? '').trim();
  const argonCleaned = stripQuotaWarningPrefix(argonMsg);
  const carbonCleaned = stripQuotaWarningPrefix(carbonMsg);

  if (contract.quotaWarnings.length > 0) {
    const seen = new Set<string>();
    const messages: string[] = [];
    for (const rawWarning of contract.quotaWarnings) {
      const warning = String(rawWarning ?? '').trim();
      if (!warning) continue;
      if (
        suppressCarriedGroups &&
        (warning === 'CARRIED_GROUPS' || warning.startsWith('CARRIED_GROUPS:'))
      ) {
        continue;
      }
      if (
        warning.startsWith('ARGON_') ||
        warning.startsWith('CARBON_') ||
        (argonMsg && warning === argonMsg) ||
        (carbonMsg && warning === carbonMsg)
      ) {
        continue;
      }
      const cleaned = stripQuotaWarningPrefix(warning);
      if (!cleaned) continue;
      if (
        (argonMsg && (cleaned === argonMsg || cleaned === argonCleaned)) ||
        (carbonMsg && (cleaned === carbonMsg || cleaned === carbonCleaned))
      ) {
        continue;
      }
      if (excludeSet.has(cleaned) || seen.has(cleaned)) continue;
      seen.add(cleaned);
      messages.push(cleaned);
    }
    if (messages.length > 0) {
      const sep = locale === 'en' ? '; ' : '；';
      const more =
        messages.length > 2
          ? translate(locale, 'quota.warning.more_suffix', { count: messages.length - 2 })
          : '';
      return messages.slice(0, 2).join(sep) + more;
    }
    if (normalizedExcluding.length > 0 || suppressCarriedGroups) return '';
  }

  if (contract.refreshComplete === false) {
    return translate(locale, 'quota.warning.partial_refresh');
  }
  return '';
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
    case '全部可用模型':
    case 'all available models':
    case '全部主力模型':
    case 'all core models':
      return 'all';
    case 'gemini_all':
    case 'gemini 全系模型':
    case 'all gemini models':
    case 'gemini 全系（含 argon）':
    case 'all gemini (incl. argon)':
      return 'gemini_all';
    case 'gemini':
    case 'gemini（基础池）':
    case 'gemini (base pool)':
      return 'gemini';
    case 'claude':
    case '3p':
    case 'claude/gpt':
    case 'gpt':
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
