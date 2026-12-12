import {
  buildAccountQuotaOverview,
  type QuotaData,
  type QuotaOverview,
} from './account-quota.js';

export type QuotaCycleWindowKind = '5h' | 'weekly' | 'daily';

export interface QuotaCycleSnapshotInput {
  snapshot_key: string;
  account_id: string;
  account_email: string;
  subscription_tier: string;
  environment_kind: 'local' | 'ssh';
  environment_id: string;
  pool_key: string;
  pool_display_name: string;
  is_standalone: boolean;
  included_subfamilies: string[];
  excluded_subfamilies: string[];
  window_kind: QuotaCycleWindowKind;
  cycle_start_sec: number;
  cycle_reset_sec: number;
  cycle_bucket_sec: number;
  remaining_pct: number;
  used_pct: number;
  observed_at: number;
  source: 'live';
}

export interface QuotaCycleSnapshotRow {
  snapshot_key: string;
  account_id: string;
  account_email: string;
  account_email_lower: string;
  subscription_tier: string;
  environment_kind: 'local' | 'ssh';
  environment_id: string;
  pool_key: string;
  pool_display_name: string;
  is_standalone: boolean;
  included_subfamilies: string[];
  excluded_subfamilies: string[];
  window_kind: QuotaCycleWindowKind;
  cycle_start_sec: number;
  cycle_reset_sec: number;
  cycle_bucket_sec: number;
  min_remaining_pct: number;
  latest_remaining_pct: number;
  max_used_pct: number;
  first_observed_at: number;
  last_observed_at: number;
  peak_observed_at: number;
  observation_count: number;
  source: string;
}

export interface QuotaCycleSnapshotQueryOptions {
  accountId?: string;
  accountEmail?: string;
  poolKey?: string;
  windowKind?: QuotaCycleWindowKind;
  sinceResetSec?: number;
  sinceResetExclusiveSec?: number;
  untilResetSec?: number;
  maxCycleStartSec?: number;
  maxObservedAtSec?: number;
  maxPeakObservedAtSec?: number;
  minUsedPct?: number;
  limit?: number;
}

export interface QuotaCycleObservationInput {
  accountId?: string | null;
  accountEmail?: string | null;
  subscriptionTier?: string | null;
  environmentKind?: 'local' | 'ssh';
  environmentId?: string | null;
  quota?: QuotaData | null;
  overview?: QuotaOverview | null;
  nowMs?: number;
  staleAfterSeconds?: number;
}

const FIVE_HOUR_SEC = 5 * 3600;
const DAILY_SEC = 24 * 3600;
const WEEKLY_SEC = 7 * 86_400;

const FIVE_HOUR_BUCKET_SEC = 300;
const DAILY_BUCKET_SEC = 300;
const WEEKLY_BUCKET_SEC = 900;

const MAX_FUTURE_CYCLE_START_SKEW_SEC = 180;
const MAX_OBSERVED_AFTER_RESET_SKEW_SEC = 60;
const PCT_COMPLEMENT_TOLERANCE = 0.1;

function slugifyPoolKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizePoolIdentity(
  key: string,
  rawTitle: string,
  isStandalone: boolean,
): { key: string; displayName: string } {
  const lowKey = key.trim().toLowerCase();
  const lowTitle = rawTitle.trim().toLowerCase();
  if (!isStandalone) {
    if (
      lowKey === 'gemini' ||
      (lowTitle.includes('gemini') && !lowTitle.includes('argon') && !lowTitle.includes('carbon'))
    ) {
      return { key: 'gemini', displayName: 'Gemini' };
    }
    if (
      lowKey === 'claude' ||
      lowKey === 'claude_gpt' ||
      lowTitle.includes('claude') ||
      lowTitle.includes('gpt')
    ) {
      const cleaned = rawTitle.trim();
      const displayName = !cleaned
        ? 'Claude/GPT'
        : lowTitle.includes('claude') && (lowTitle.includes('gpt') || lowTitle.includes('openai'))
          ? 'Claude/GPT'
          : lowTitle.includes('claude')
            ? 'Claude'
            : lowTitle.includes('gpt') || lowTitle.includes('openai')
              ? 'GPT'
              : cleaned;
      return { key: 'claude', displayName };
    }
  } else {
    if (lowKey === 'gemini') {
      return { key: 'gemini', displayName: rawTitle.trim() || 'Gemini' };
    }
    if (lowKey === 'claude' || lowKey === 'claude_gpt') {
      return { key: 'claude', displayName: rawTitle.trim() || 'Claude/GPT' };
    }
  }
  const displayName = rawTitle.trim() || key.trim();
  const resolvedKey = lowKey || slugifyPoolKey(displayName) || displayName.toLowerCase();
  return { key: resolvedKey, displayName };
}

function normalizeWindowKind(rawPeriod: string): QuotaCycleWindowKind | null {
  const norm = rawPeriod.trim().toLowerCase();
  if (norm === '5h' || norm === 'fivehour' || norm === 'five_hour') return '5h';
  if (norm === 'weekly' || norm === 'week') return 'weekly';
  if (norm === 'daily' || norm === 'day' || norm === '24h') return 'daily';
  return null;
}

function windowDurationSec(kind: QuotaCycleWindowKind): number {
  if (kind === '5h') return FIVE_HOUR_SEC;
  if (kind === 'daily') return DAILY_SEC;
  return WEEKLY_SEC;
}

export function bucketCycleResetSec(resetSec: number, kind: QuotaCycleWindowKind): number {
  const step = kind === 'weekly'
    ? WEEKLY_BUCKET_SEC
    : kind === 'daily'
      ? DAILY_BUCKET_SEC
      : FIVE_HOUR_BUCKET_SEC;
  return Math.round(resetSec / step) * step;
}

function roundPct4(value: number): number {
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10_000) / 10_000;
}

function sanitizeSubscriptionTier(rawTier: string | null | undefined, overviewTier: string | null | undefined): string {
  const pick = (value: string | null | undefined): string => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    // H-70: Avoid persisting localized pending placeholders ("待确认" / "待获取" / "Pending") as concrete tiers.
    if (/^(?:待获取|待确认|pending|unknown|n\/a|--|-)$/i.test(trimmed)) return '';
    return trimmed.slice(0, 64);
  };
  return pick(rawTier) || pick(overviewTier);
}

function normalizeSubfamilyList(list: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const clean = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.sort();
}

/**
 * 从单次新鲜 live 配额观测中提取所有活跃周期的快照输入。
 * 严格遵循零编造原则：
 * - 仅接受 source === 'live' 且非 stale、known === true 的窗口；
 * - 仅接受具备有效未来 resetTime 且周期起点不超过当前时间 (+180s 容差) 的活跃周期；
 * - 保留原始浮点精度 (remaining_fraction * 100) 与当时子池归属关系。
 */
export function extractQuotaCycleSnapshots(input: QuotaCycleObservationInput): QuotaCycleSnapshotInput[] {
  const quota = input.quota;
  if (!quota && !input.overview) return [];
  if (quota && quota.source && quota.source !== 'live') return [];

  const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
  const accountEmail = typeof input.accountEmail === 'string' ? input.accountEmail.trim() : '';
  const accountEmailLower = accountEmail.toLowerCase();
  if (!accountId && !accountEmailLower) return [];

  const accountScopeKey = accountEmailLower ? `email:${accountEmailLower}` : `id:${accountId}`;
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
    ? input.nowMs
    : Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const overview = input.overview ?? buildAccountQuotaOverview(
    { quota },
    {
      nowMs,
      ...(typeof input.staleAfterSeconds === 'number' && input.staleAfterSeconds > 0
        ? { staleAfterSeconds: input.staleAfterSeconds }
        : {}),
    },
  );
  const projected = Array.isArray(overview.projectedQuotaGroups) ? overview.projectedQuotaGroups : [];
  if (projected.length === 0) return [];

  const envKind: 'local' | 'ssh' = input.environmentKind === 'ssh' ? 'ssh' : 'local';
  const rawEnvId = typeof input.environmentId === 'string' ? input.environmentId.trim() : '';
  const envId = envKind === 'ssh' ? (rawEnvId || 'ssh') : 'local';
  const subscriptionTier = sanitizeSubscriptionTier(
    input.subscriptionTier ?? quota?.subscription_tier,
    overview.subscriptionTier,
  );

  const standaloneKeys: string[] = [];
  for (const group of projected) {
    if (!group.isStandalone) continue;
    const identity = normalizePoolIdentity(group.key, group.displayName, true);
    if (identity.key && !standaloneKeys.includes(identity.key)) {
      standaloneKeys.push(identity.key);
    }
  }

  const includedByCorePool: Record<string, string[]> = { gemini: [], claude: [] };
  if (overview.argonStatus?.pooledInFamily === 'gemini' || overview.argonStatus?.pooledInFamily === 'claude') {
    includedByCorePool[overview.argonStatus.pooledInFamily]!.push('argon');
  }
  if (overview.carbonStatus?.pooledInFamily === 'gemini' || overview.carbonStatus?.pooledInFamily === 'claude') {
    includedByCorePool[overview.carbonStatus.pooledInFamily]!.push('carbon');
  }

  const results: QuotaCycleSnapshotInput[] = [];
  const seenKeys = new Set<string>();

  for (const group of projected) {
    const identity = normalizePoolIdentity(group.key, group.displayName, group.isStandalone);
    if (!identity.key) continue;

    const includedSubfamilies = normalizeSubfamilyList(
      !group.isStandalone ? (includedByCorePool[identity.key] ?? []) : [],
    );
    const excludedSubfamilies = normalizeSubfamilyList(
      !group.isStandalone
        ? standaloneKeys.filter(sk => !includedSubfamilies.includes(sk))
        : standaloneKeys.filter(
            sk => sk !== identity.key && sk.startsWith(`${identity.key}-`),
          ),
    );

    for (const win of group.windows ?? []) {
      if (!win || win.known !== true || win.stale === true) continue;
      if (win.source && win.source !== 'live') continue;
      if (typeof win.remaining !== 'number' || !Number.isFinite(win.remaining)) continue;
      if (win.remaining < 0 || win.remaining > 1) continue;

      const windowKind = normalizeWindowKind(win.period);
      if (!windowKind) continue;

      if (!win.resetTime || typeof win.resetTime !== 'string') continue;
      const resetMs = Date.parse(win.resetTime);
      if (!Number.isFinite(resetMs) || resetMs <= nowMs) continue;

      const cycleResetSec = Math.round(resetMs / 1000);
      const durationSec = windowDurationSec(windowKind);
      const cycleStartSec = cycleResetSec - durationSec;
      if (cycleStartSec <= 0 || cycleStartSec > nowSec + MAX_FUTURE_CYCLE_START_SKEW_SEC) continue;

      const rawObservedAt = typeof win.observedAt === 'number' && Number.isFinite(win.observedAt) && win.observedAt > 0
        ? Math.floor(win.observedAt)
        : (typeof quota?.last_updated === 'number' && Number.isFinite(quota.last_updated) && quota.last_updated > 0
          ? Math.floor(quota.last_updated)
          : nowSec);
      const observedAt = Math.min(rawObservedAt, nowSec + 60);
      if (observedAt < cycleStartSec - MAX_FUTURE_CYCLE_START_SKEW_SEC) continue;

      const cycleBucketSec = bucketCycleResetSec(cycleResetSec, windowKind);
      const snapshotKey = `${accountScopeKey}|${identity.key}|${windowKind}|${cycleBucketSec}`;
      if (seenKeys.has(snapshotKey)) continue;
      seenKeys.add(snapshotKey);

      const remainingPct = roundPct4(win.remaining * 100);
      const usedPct = roundPct4((1 - win.remaining) * 100);

      results.push({
        snapshot_key: snapshotKey,
        account_id: accountId,
        account_email: accountEmail,
        subscription_tier: subscriptionTier,
        environment_kind: envKind,
        environment_id: envId,
        pool_key: identity.key,
        pool_display_name: identity.displayName,
        is_standalone: group.isStandalone === true,
        included_subfamilies: includedSubfamilies,
        excluded_subfamilies: excludedSubfamilies,
        window_kind: windowKind,
        cycle_start_sec: cycleStartSec,
        cycle_reset_sec: cycleResetSec,
        cycle_bucket_sec: cycleBucketSec,
        remaining_pct: remainingPct,
        used_pct: usedPct,
        observed_at: observedAt,
        source: 'live',
      });
    }
  }

  return results;
}

export function validQuotaCycleSnapshotInput(item: unknown): item is QuotaCycleSnapshotInput {
  if (!item || typeof item !== 'object') return false;
  const r = item as QuotaCycleSnapshotInput;
  if (typeof r.snapshot_key !== 'string' || r.snapshot_key.trim().length === 0 || r.snapshot_key.length > 512) {
    return false;
  }
  if (typeof r.account_id !== 'string' || typeof r.account_email !== 'string') return false;
  if (!r.account_id.trim() && !r.account_email.trim()) return false;
  if (typeof r.subscription_tier !== 'string') return false;
  if (r.environment_kind !== 'local' && r.environment_kind !== 'ssh') return false;
  if (typeof r.environment_id !== 'string' || r.environment_id.trim().length === 0) return false;
  if (typeof r.pool_key !== 'string' || r.pool_key.trim().length === 0) return false;
  if (typeof r.pool_display_name !== 'string') return false;
  if (typeof r.is_standalone !== 'boolean') return false;
  if (!Array.isArray(r.included_subfamilies) || !r.included_subfamilies.every(s => typeof s === 'string')) return false;
  if (!Array.isArray(r.excluded_subfamilies) || !r.excluded_subfamilies.every(s => typeof s === 'string')) return false;
  if (r.window_kind !== '5h' && r.window_kind !== 'weekly' && r.window_kind !== 'daily') return false;
  if (
    !Number.isSafeInteger(r.cycle_start_sec) || r.cycle_start_sec <= 0 ||
    !Number.isSafeInteger(r.cycle_reset_sec) || r.cycle_reset_sec <= r.cycle_start_sec ||
    !Number.isSafeInteger(r.cycle_bucket_sec) || r.cycle_bucket_sec <= 0 ||
    !Number.isSafeInteger(r.observed_at) || r.observed_at <= 0
  ) {
    return false;
  }
  if (
    r.observed_at < r.cycle_start_sec - MAX_FUTURE_CYCLE_START_SKEW_SEC ||
    r.observed_at > r.cycle_reset_sec + MAX_OBSERVED_AFTER_RESET_SKEW_SEC
  ) {
    return false;
  }
  if (
    typeof r.remaining_pct !== 'number' || !Number.isFinite(r.remaining_pct) || r.remaining_pct < 0 || r.remaining_pct > 100 ||
    typeof r.used_pct !== 'number' || !Number.isFinite(r.used_pct) || r.used_pct < 0 || r.used_pct > 100
  ) {
    return false;
  }
  if (Math.abs((r.remaining_pct + r.used_pct) - 100) > PCT_COMPLEMENT_TOLERANCE) {
    return false;
  }
  if (r.source !== 'live') return false;
  return true;
}
