import type { ResolvedLocale } from './i18n';
import { parseQuotaContract } from './quota';
import type { AccountRecord, EnvironmentNode } from './types';

export type SshHostState = 'online' | 'auth_expired' | 'offline_recent' | 'historical_only';

export interface NormalizedSshEnv {
  id: string;
  hostLabel: string;
  state: SshHostState;
  windowCount: number;
  probing: boolean;
  email: string;
  name: string;
  tier: string;
  matchedLocalAccountId?: string;
  lastError: string;
  quotaLastUpdated: number;
  lastUsageSyncedAt: number;
  focused: boolean;
  raw: EnvironmentNode;
}

export function normalizeSshState(env: EnvironmentNode): SshHostState {
  const rec = env as Record<string, unknown>;
  const raw = String(env.lifecycleState ?? rec.lifecycle_state ?? env.state ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'auth_expired') return 'auth_expired';
  if (raw === 'historical_only') return 'historical_only';
  if (raw === 'disconnected' || raw === 'offline_recent' || raw === 'offline') return 'offline_recent';
  if (raw === 'online' || raw === 'connected') return 'online';
  if (env.online === false) return 'offline_recent';
  return 'online';
}

export function cleanSshHostLabel(raw: string | undefined, fallback: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^(?:ssh\s*(?:[:·]|-\s)\s*|host:\s*)+/i, '')
    .trim();
  return cleaned || fallback;
}

const maskedSshIndexByKey = new Map<string, number>();

export function getStableMaskedSshHostIndex(envId: string | undefined, rawHost: string | undefined): number {
  const cleanId = String(envId ?? '').trim().toLowerCase();
  const cleanHost = cleanSshHostLabel(rawHost, '').toLowerCase();
  const key = cleanId || cleanHost || 'remote';
  const existing = maskedSshIndexByKey.get(key);
  if (existing !== undefined) return existing;
  const next = maskedSshIndexByKey.size + 1;
  maskedSshIndexByKey.set(key, next);
  return next;
}

export function displaySshHostLabel(
  rawHost: string | undefined,
  envId: string | undefined,
  masked: boolean,
  locale: ResolvedLocale,
  fallback: string,
): string {
  const trimmedId = String(envId ?? '').trim();
  if (trimmedId === 'local') {
    return locale === 'en' ? 'Local' : '本机';
  }
  const cleaned = cleanSshHostLabel(rawHost, '');
  if (masked) {
    if (cleaned.startsWith('SSH 环境 ') || cleaned.startsWith('SSH Host ')) {
      return cleaned;
    }
    const index = getStableMaskedSshHostIndex(trimmedId, cleaned || rawHost);
    return locale === 'en' ? `SSH Host ${index}` : `SSH 环境 ${index}`;
  }
  if (cleaned) return cleaned;
  return cleanSshHostLabel(trimmedId, fallback);
}

export function toEpochMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 10_000_000_000 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function normalizeSshEnvironment(
  env: EnvironmentNode,
  remoteFallback: string,
  options?: { masked?: boolean; locale?: ResolvedLocale },
): NormalizedSshEnv {
  const rec = env as Record<string, unknown>;
  const quotaObj =
    rec.quota && typeof rec.quota === 'object' ? (rec.quota as Record<string, unknown>) : null;
  const id = String(env.environmentId ?? env.id ?? env.remoteKey ?? '').trim();
  const rawHost = env.hostLabel ?? env.host_label ?? env.label ?? id;
  const hostLabel = options?.masked
    ? displaySshHostLabel(rawHost, id, true, options.locale ?? 'zh-Hans', remoteFallback)
    : cleanSshHostLabel(rawHost, remoteFallback);
  const state = normalizeSshState({
    ...env,
    lifecycleState:
      env.lifecycleState ?? (rec.lifecycle_state as EnvironmentNode['lifecycleState']),
  });
  const quotaLastUpdated = toEpochMs(
    rec.lastQuotaObservedAt ??
      rec.last_quota_observed_at ??
      env.quotaLastUpdated ??
      env.observedAt ??
      quotaObj?.last_updated ??
      quotaObj?.lastUpdated,
  );
  const lastUsageSyncedAt = toEpochMs(
    env.lastUsageSyncedAt ?? rec.last_synced_at ?? rec.lastSyncedAt,
  );
  const flattenedRaw: EnvironmentNode = quotaObj ? { ...quotaObj, ...env } : env;

  return {
    id,
    hostLabel,
    state,
    windowCount: Number(env.windowCount ?? rec.window_count ?? 0) || 0,
    probing: env.probing === true,
    email: String(
      rec.accountEmail ?? rec.account_email ?? env.email ?? quotaObj?.email ?? '',
    ).trim(),
    name: String(
      rec.accountName ?? rec.account_name ?? env.name ?? quotaObj?.name ?? '',
    ).trim(),
    tier: String(
      env.tier ?? quotaObj?.tier ?? quotaObj?.subscription_tier ?? rec.subscriptionTier ?? rec.subscription_tier ?? '',
    ).trim(),
    matchedLocalAccountId:
      String(env.matchedLocalAccountId ?? rec.matched_local_account_id ?? '').trim() || undefined,
    lastError: String(env.lastError ?? rec.last_error ?? '').trim(),
    quotaLastUpdated,
    lastUsageSyncedAt,
    focused: env.focused === true,
    raw: flattenedRaw,
  };
}

export function sshStateSortOrder(state: SshHostState): number {
  switch (state) {
    case 'online':
      return 3;
    case 'auth_expired':
      return 2;
    case 'offline_recent':
      return 1;
    case 'historical_only':
      return 0;
  }
}

export function isReachableSshState(state: SshHostState): boolean {
  return state === 'online' || state === 'auth_expired';
}

export function normalizeAndSortSshHosts(
  environments: ReadonlyArray<EnvironmentNode>,
  remoteFallback: string,
  options?: { masked?: boolean; locale?: ResolvedLocale },
): NormalizedSshEnv[] {
  return environments
    .map((env) => normalizeSshEnvironment(env, remoteFallback, options))
    .sort((a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel));
}

export function partitionSshHostsByAccount(
  hosts: ReadonlyArray<NormalizedSshEnv>,
  accounts: ReadonlyArray<AccountRecord>,
): { sshByLocalId: Map<string, NormalizedSshEnv[]>; unmanagedSshHosts: NormalizedSshEnv[] } {
  const sshByLocalId = new Map<string, NormalizedSshEnv[]>();
  const unmanagedSshHosts: NormalizedSshEnv[] = [];
  for (const host of hosts) {
    const hostEmailLower = host.email ? host.email.toLowerCase() : '';
    const local = accounts.find(
      (a) =>
        (host.matchedLocalAccountId && a.id === host.matchedLocalAccountId) ||
        (hostEmailLower !== '' && a.email.toLowerCase() === hostEmailLower),
    );
    if (local) {
      const list = sshByLocalId.get(local.id) ?? [];
      list.push(host);
      sshByLocalId.set(local.id, list);
    } else {
      unmanagedSshHosts.push(host);
    }
  }
  return { sshByLocalId, unmanagedSshHosts };
}

export function sshStatePillClass(state: SshHostState): string {
  switch (state) {
    case 'online':
      return 'gb-pill-success';
    case 'auth_expired':
      return 'gb-pill-warning';
    case 'offline_recent':
    case 'historical_only':
      return 'gb-pill-neutral';
  }
}

export function sshStateI18nKey(state: SshHostState): string {
  return `ssh.picker.state.${state}`;
}

/**
 * Redact credentials from a proxy URL before rendering in UI text or diagnostics.
 * Example: http://user:pass@127.0.0.1:7890 -> http://***@127.0.0.1:7890
 */
export function redactProxyUrl(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  const schemePrefix = schemeMatch ? `${schemeMatch[1].toLowerCase()}://` : '';
  const rest = schemeMatch ? trimmed.slice(schemeMatch[0].length) : trimmed;
  const slashIdx = rest.search(/[/?#]/);
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) return `${schemePrefix}${authority}`;
  return `${schemePrefix}***@${authority.slice(atIdx + 1)}`;
}

const REMOTE_FUSION_QUOTA_KEYS = [
  'quota',
  'quotaGroups',
  'familyWindows',
  'familyModelQuota',
  'argonStatus',
  'carbonStatus',
  'standaloneModels',
  'refreshState',
  'quotaWarnings',
] as const;

/**
 * Mirrors macOS `SshEnvironmentResolver.fuseAccountQuota` so saved accounts running on an online
 * SSH host render live remote quota and source attribution while suppressing stale standby notices.
 */
export function fuseAccountWithSshHosts(
  acc: AccountRecord,
  matchedHosts: NormalizedSshEnv[] | undefined,
  locale: ResolvedLocale,
): { fused: AccountRecord; quotaFromHost: string | null; hasOnlineHost: boolean } {
  if (!matchedHosts || matchedHosts.length === 0) {
    return { fused: acc, quotaFromHost: null, hasOnlineHost: false };
  }
  const onlineHosts = matchedHosts.filter((h) => h.state === 'online');
  const hasOnlineHost = onlineHosts.length > 0;
  const localTsMs = toEpochMs(
    (acc.quota as { last_updated?: unknown } | null)?.last_updated ??
      acc.quota_last_updated ??
      acc.quotaLastUpdated,
  );

  let bestHost: NormalizedSshEnv | null = null;
  let bestHostTsMs = -1;
  for (const host of onlineHosts) {
    if (host.probing) continue;
    const contract = parseQuotaContract(host.raw as Record<string, unknown>, locale);
    if (contract.displayGroups.length === 0) continue;
    if (host.quotaLastUpdated > bestHostTsMs) {
      bestHost = host;
      bestHostTsMs = host.quotaLastUpdated;
    }
  }

  const fused: AccountRecord = hasOnlineHost
    ? { ...acc, standbyRefreshStatus: undefined }
    : { ...acc };

  if (bestHost && (bestHost.quotaLastUpdated > localTsMs || localTsMs <= 0)) {
    const remoteRaw = bestHost.raw as Record<string, unknown>;
    const fusedRec = fused as Record<string, unknown>;
    for (const key of REMOTE_FUSION_QUOTA_KEYS) {
      if (remoteRaw[key] !== undefined) {
        fusedRec[key] = remoteRaw[key];
      }
    }
    if (bestHost.quotaLastUpdated > 0) {
      fused.quota_last_updated = bestHost.quotaLastUpdated;
      fused.quotaLastUpdated = bestHost.quotaLastUpdated;
      if (fused.quota && typeof fused.quota === 'object') {
        fused.quota = { ...fused.quota, last_updated: bestHost.quotaLastUpdated };
      }
    }
    if (bestHost.tier) {
      fused.subscription_tier = bestHost.tier;
    }
    fused.quotaSourceEnvironmentId = bestHost.id;
    delete fused.quota_refresh_error;
    delete fusedRec.quotaRefreshError;
    delete fused.stale_groups;
    delete fused.staleGroups;
    if (remoteRaw.quota === undefined && fused.quota && typeof fused.quota === 'object') {
      const qCopy = { ...fused.quota };
      delete qCopy.stale_groups;
      delete qCopy.staleGroups;
      fused.quota = qCopy;
    }
    return { fused, quotaFromHost: bestHost.hostLabel, hasOnlineHost };
  }

  const sourceEnvId = String(acc.quotaSourceEnvironmentId ?? '').trim();
  let quotaFromHost: string | null = null;
  if (sourceEnvId && sourceEnvId !== 'local') {
    quotaFromHost =
      matchedHosts.find((h) => h.id === sourceEnvId)?.hostLabel ??
      onlineHosts[0]?.hostLabel ??
      null;
  } else if (bestHost && bestHost.quotaLastUpdated > 0 && bestHost.quotaLastUpdated === localTsMs) {
    quotaFromHost = bestHost.hostLabel;
  }

  return { fused, quotaFromHost, hasOnlineHost };
}
