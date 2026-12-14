import {
  extractThinkingEffort,
  normalizeThinkingEffort,
  THINKING_EFFORT_SUFFIX_RE,
  type ThinkingEffortLevel,
} from '../model-identity.js';
import type { QuotaCycleWindowKind } from '../quota-cycle-snapshots.js';
import {
  formatLocalDate,
  resolveCanonicalScopedSessionKey,
  resolveCanonicalSessionBaseKey,
} from '../usage-aggregate.js';
import { CANONICAL_UNKNOWN_MODEL, resolveDatabaseModelFullName } from '../usage-types.js';
import { GENERIC_GEMINI_TIER_TOKENS } from './constants.js';
import { containsUnsafePublicPii } from './helpers-sanitize.js';
import type { InsightEventSample, InsightsRangePreset, StreakDateRange } from './types.js';

export function resolveInsightsWindowBounds(
  range: InsightsRangePreset,
  nowMs: number,
): { startSec: number | null; endExclusiveSec: number; startDate: string | null; endDate: string } {
  const nowDate = new Date(nowMs);
  const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
  const endExclusiveSec = Math.floor(endOfToday.getTime() / 1000);
  const endDate = formatLocalDate(new Date(nowMs));
  if (range === 'all') {
    return { startSec: null, endExclusiveSec, startDate: null, endDate };
  }
  const days = range === '30d' ? 30 : range === '90d' ? 90 : 365;
  const startDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - (days - 1), 0, 0, 0, 0);
  const startSec = Math.floor(startDay.getTime() / 1000);
  return { startSec, endExclusiveSec, startDate: formatLocalDate(startDay), endDate };
}

export function matchesInsightAccountFilter(
  accountId: string,
  accountEmailLower: string,
  filterAccountId: string,
  filterAccountEmailLower: string,
): boolean {
  if (filterAccountId === 'all' && !filterAccountEmailLower) return true;
  if (filterAccountId === 'unattributed') {
    return !accountId && !accountEmailLower;
  }
  const isEmailFormFilter = Boolean(filterAccountId && filterAccountId !== 'all' && filterAccountId.includes('@'));
  if (filterAccountId && filterAccountId !== 'all') {
    if (accountId && accountId === filterAccountId) {
      return true;
    }
    // D02: Explicit non-empty conflicting account_id must never be merged across accounts via shared email
    if (accountId && !isEmailFormFilter) {
      return false;
    }
  }
  const targetEmail = filterAccountEmailLower || (isEmailFormFilter ? filterAccountId.toLowerCase() : '');
  if (targetEmail && accountEmailLower && accountEmailLower === targetEmail) {
    return true;
  }
  return false;
}

export function matchesInsightEnvironmentFilter(
  envKind: 'local' | 'ssh',
  envId: string,
  filterEnvId: string,
): boolean {
  if (filterEnvId === 'all') return true;
  if (filterEnvId === 'local') return envKind === 'local';
  if (filterEnvId === 'ssh') return envKind === 'ssh';
  return envId === filterEnvId;
}

export function normalizeInsightBaseModel(rawModel: string): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return CANONICAL_UNKNOWN_MODEL;
  const hydrated = resolveDatabaseModelFullName(raw, null);
  const stripped = hydrated.replace(THINKING_EFFORT_SUFFIX_RE, '').trim();
  return stripped || hydrated || raw;
}

export function resolveInsightThinkingEffort(
  rawEffort: string | undefined,
  rawModel: string,
): ThinkingEffortLevel | null {
  return normalizeThinkingEffort(rawEffort) ?? (rawModel ? extractThinkingEffort(rawModel) ?? null : null);
}

export function resolveSessionKey(
  ev: Pick<InsightEventSample, 'trajectory_id' | 'db_file' | 'source_id'>,
): string | null {
  return resolveCanonicalSessionBaseKey(ev);
}

/**
 * A04.1 + D16: 带账号与环境作用域的稳定会话键（结构化 null-byte 元组，优先稳定 account_id 且保原大小写，
 * 避免同账号历史 ID-only 与 ID+邮箱 事件分裂或分隔符碰撞）。
 */
export function resolveScopedSessionKey(
  ev: Pick<InsightEventSample, 'trajectory_id' | 'db_file' | 'source_id' | 'account_id' | 'account_email_lower' | 'env_kind' | 'env_id'>,
): string | null {
  const key = resolveCanonicalScopedSessionKey(ev);
  return key || null;
}

export function buildShortModelName(displayName: string): string {
  const clean = (displayName || '').trim();
  if (!clean) return '—';
  // Explicit collision-free rules for popular model families
  const claudeMatch = clean.match(/^Claude\s+((?:Sonnet|Opus|Haiku)\s+[0-9]+(?:\.[0-9]+)?(?:\s+[A-Za-z0-9-]+)?)/i);
  if (claudeMatch?.[1]) return claudeMatch[1].trim();
  const claudeVerFirst = clean.match(/^Claude\s+([0-9]+(?:\.[0-9]+)?\s+(?:Sonnet|Opus|Haiku))/i);
  if (claudeVerFirst?.[1]) return claudeVerFirst[1].trim();
  const geminiMatch = clean.match(/^Gemini[\s-]+([0-9]+(?:\.[0-9]+)?)[\s-]+([A-Za-z][A-Za-z0-9-]*)/i);
  if (geminiMatch?.[1] && geminiMatch?.[2]) {
    const version = geminiMatch[1];
    const variant = geminiMatch[2];
    const variantTokens = variant.toLowerCase().split(/[-_\s]+/).filter(Boolean);
    const isGenericTier = variantTokens.length > 0 && variantTokens.every(tok => GENERIC_GEMINI_TIER_TOKENS.has(tok));
    if (!isGenericTier) {
      return variant.charAt(0).toUpperCase() + variant.slice(1);
    }
    return `${version} ${variant}`;
  }
  const gptMatch = clean.match(/^(GPT-[0-9A-Za-z.]+)(?:\s+(Mini|Nano|Turbo|Pro|Codex))?/i);
  if (gptMatch?.[1]) {
    if (gptMatch[2] && gptMatch[2].toLowerCase() !== 'codex') {
      return `${gptMatch[1]} ${gptMatch[2]}`;
    }
    return gptMatch[1];
  }
  if (clean.length <= 14) return clean;
  const withoutVendor = clean.replace(/^(?:Claude|Gemini|Google|OpenAI|Anthropic)\s+/i, '').trim();
  if (withoutVendor && withoutVendor.length <= 14) return withoutVendor;
  const base = withoutVendor || clean;
  return base.length <= 14 ? base : `${base.slice(0, 13)}…`;
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  dow: number; // 0=Sun..6=Sat
  hour: number;
  dayKey: string;
  dayLabel: string;
  weekKey: string;
  weekLabel: string;
  monthKey: string;
  bucketStartMinute: number;
}

export function createQuarterDateTimeResolver() {
  const cache = new Map<number, LocalDateTimeParts>();
  let lastMinuteBucket = -1;
  let lastMinuteResult: (LocalDateTimeParts & { minute: number }) | null = null;
  return (sec: number): LocalDateTimeParts & { minute: number } => {
    const mBucket = Math.floor(sec / 60);
    if (mBucket === lastMinuteBucket && lastMinuteResult !== null) {
      return lastMinuteResult;
    }
    const q = Math.floor(sec / 900);
    let base = cache.get(q);
    if (!base) {
      const qSec = q * 900;
      const d = new Date(qSec * 1000);
      const year = d.getFullYear();
      const month = d.getMonth() + 1;
      const day = d.getDate();
      const dow = d.getDay();
      const hour = d.getHours();
      const dayKey = `${year}-${pad2(month)}-${pad2(day)}`;
      const dayLabel = `${pad2(month)}-${pad2(day)}`;
      const diffToMon = (dow + 6) % 7;
      const monday = new Date(year, month - 1, day - diffToMon);
      const weekKey = `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
      const weekLabel = `${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
      const monthKey = `${year}-${pad2(month)}`;
      base = {
        year,
        month,
        day,
        dow,
        hour,
        dayKey,
        dayLabel,
        weekKey,
        weekLabel,
        monthKey,
        bucketStartMinute: d.getMinutes(),
      };
      if (cache.size >= 32_768) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(q, base);
    }
    const offsetMin = Math.max(0, Math.min(14, Math.floor((sec - q * 900) / 60)));
    const res = { ...base, minute: (base.bucketStartMinute + offsetMin) % 60 };
    lastMinuteBucket = mBucket;
    lastMinuteResult = res;
    return res;
  };
}

export function dayKeyFromSec(sec: number): { key: string; label: string } {
  const d = new Date(sec * 1000);
  const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return { key, label: `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` };
}

export function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function round1(n: number): number {
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Exact quantile from an integer frequency histogram (bit-for-bit identical to sorted linear interpolation, O(distinct_values) memory).
 */
export function quantileFromHistogram(hist: Map<number, number>, q: number): number | null {
  let total = 0;
  for (const c of hist.values()) total += c;
  if (total === 0) return null;
  const entries = [...hist.entries()].sort((a, b) => a[0] - b[0]);
  if (total === 1) return entries[0]![0];
  const pos = Math.max(0, Math.min(1, q)) * (total - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  let acc = 0;
  let valLo = entries[entries.length - 1]![0];
  let valHi = valLo;
  let foundLo = false;
  for (const [val, cnt] of entries) {
    const nextAcc = acc + cnt;
    if (!foundLo && lo < nextAcc) {
      valLo = val;
      foundLo = true;
    }
    if (hi < nextAcc) {
      valHi = val;
      break;
    }
    acc = nextAcc;
  }
  if (lo === hi) return valLo;
  return valLo + (valHi - valLo) * (pos - lo);
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatTaskDurationCompact(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 1) return '<1s';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return '$0.00';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (abs < 0.01) return `${sign}< $0.01`;
  if (abs >= 1000) return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (abs >= 100) return `${sign}$${abs.toFixed(1)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * D10: 确定性整数分最大余数闭合分配（仅向原始正值项分配余数分，不污染零值或未计价桶）。
 * 保证 sum(allocatedCents) === targetTotalCents，且配合 savedCents = grossCents - netCents
 * 同时实现横向守恒（net + saved === gross）与纵向可加（分桶之和 === 总额）。
 */
export function allocateClosedCents(
  entries: Array<{ key: string; rawUsd: number }>,
  targetTotalCents?: number,
): Map<string, number> {
  const positive = entries.filter(e => Number.isFinite(e.rawUsd) && e.rawUsd > 0);
  const out = new Map<string, number>();
  for (const e of entries) out.set(e.key, 0);
  if (positive.length === 0) return out;
  const rawSum = positive.reduce((s, e) => s + e.rawUsd, 0);
  const totalCents = targetTotalCents !== undefined ? Math.max(0, Math.round(targetTotalCents)) : Math.round(rawSum * 100);
  if (totalCents <= 0) return out;

  const items = positive.map(e => {
    const exact = e.rawUsd * 100;
    const floor = Math.floor(exact);
    return { key: e.key, floor, rem: exact - floor };
  });
  let diff = totalCents - items.reduce((s, it) => s + it.floor, 0);
  if (diff > 0) {
    const byRemDesc = [...items].sort((a, b) => b.rem - a.rem || a.key.localeCompare(b.key));
    let idx = 0;
    while (diff > 0 && byRemDesc.length > 0) {
      byRemDesc[idx % byRemDesc.length]!.floor += 1;
      diff -= 1;
      idx += 1;
    }
  } else if (diff < 0) {
    const byRemAsc = [...items].sort((a, b) => a.rem - b.rem || b.key.localeCompare(a.key));
    while (diff < 0) {
      const active = byRemAsc.filter(it => it.floor > 0);
      if (active.length === 0) break;
      const minFloor = active.reduce((m, it) => Math.min(m, it.floor), Infinity);
      const bulkStep = Math.min(minFloor, Math.floor(-diff / active.length));
      if (bulkStep > 0) {
        for (const it of active) {
          it.floor -= bulkStep;
        }
        diff += bulkStep * active.length;
      } else {
        for (const it of active) {
          if (diff >= 0) break;
          it.floor -= 1;
          diff += 1;
        }
      }
    }
  }
  for (const it of items) {
    out.set(it.key, it.floor);
  }
  return out;
}

export function isoDateToDayNum(iso: string): number {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return Number.NaN;
  return Math.floor(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!) / 86_400_000);
}

export function prevIsoDate(iso: string): string {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return '';
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! - 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function computeStreaks(
  dates: readonly string[],
  todayDate: string,
  allDatesForCurrent?: readonly string[],
): { longest: number; current: number; longestRange: StreakDateRange | null } {
  const normalizeSorted = (raw: readonly string[]): Array<{ date: string; num: number }> => {
    const seen = new Map<number, string>();
    for (const d of raw) {
      const n = isoDateToDayNum(d);
      if (Number.isFinite(n) && !seen.has(n)) seen.set(n, d);
    }
    return [...seen.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([num, date]) => ({ date, num }));
  };

  const inRange = normalizeSorted(dates);
  let longest = 0;
  let longestRange: StreakDateRange | null = null;
  if (inRange.length > 0) {
    longest = 1;
    let run = 1;
    let runStartIdx = 0;
    longestRange = { start: inRange[0]!.date, end: inRange[0]!.date, days: 1 };
    for (let i = 1; i < inRange.length; i++) {
      if (inRange[i]!.num === inRange[i - 1]!.num + 1) {
        run += 1;
        if (run >= longest) {
          longest = run;
          longestRange = { start: inRange[runStartIdx]!.date, end: inRange[i]!.date, days: run };
        }
      } else {
        run = 1;
        runStartIdx = i;
      }
    }
  }

  const todayNum = isoDateToDayNum(todayDate);
  const currentSource = allDatesForCurrent && allDatesForCurrent.length > 0
    ? normalizeSorted(allDatesForCurrent)
    : inRange;
  // Exclude future dates > todayNum to prevent clock-skew pollution
  const eligible = Number.isFinite(todayNum)
    ? currentSource.filter(item => item.num <= todayNum)
    : currentSource;

  let current = 0;
  if (eligible.length > 0 && Number.isFinite(todayNum)) {
    const lastNum = eligible[eligible.length - 1]!.num;
    const gap = todayNum - lastNum;
    if (gap >= 0 && gap <= 1) {
      current = 1;
      for (let i = eligible.length - 2; i >= 0; i--) {
        if (eligible[i]!.num === eligible[i + 1]!.num - 1) current += 1;
        else break;
      }
    }
  }
  return { longest, current, longestRange };
}

export function downsampleSparkline(values: number[], maxPoints = 20): number[] {
  if (values.length <= maxPoints) return values.map(v => round2(v));
  const out: number[] = [];
  const step = values.length / maxPoints;
  for (let i = 0; i < maxPoints; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end && j < values.length; j++) sum += values[j]!;
    out.push(round2(sum / Math.max(1, end - start)));
  }
  return out;
}

export function formatHourWindow(hour: number): string {
  const next = (hour + 1) % 24;
  return `${pad2(hour)}:00–${pad2(next)}:00`;
}

export function formatFlowWindow(startHour: number): string {
  const endHour = (startHour + 3) % 24;
  const endStr = endHour === 0 ? '24:00' : `${pad2(endHour)}:00`;
  return `${pad2(startHour)}:00–${endStr}`;
}

export function normalizeSubscriptionTierLabel(raw: string): string {
  const clean = (raw || '').trim();
  if (!clean) return 'UNKNOWN';
  const upper = clean.toUpperCase();
  if (upper.includes('ULTRA')) return 'ULTRA';
  if (upper.includes('ENTERPRISE')) return 'ENTERPRISE';
  if (upper.includes('PRO') || upper.includes('PREMIUM')) return 'PRO';
  if (upper.includes('FREE') || upper.includes('STARTER') || upper.includes('TRIAL')) return 'FREE';
  if (containsUnsafePublicPii(clean)) return 'CUSTOM';
  return upper;
}

export function windowPriority(w: QuotaCycleWindowKind): number {
  if (w === '5h') return 0;
  if (w === 'daily') return 1;
  return 2;
}

/** Largest Remainder Method closure so shares of a non-empty bucket sum to exactly 100.0% at 0.1% precision. */
export function allocateClosedSharesTenths(entries: Array<{ key: string; value: number }>): Record<string, number> {
  // D21: Aggregate duplicate keys via Map and build null-prototype output so keys like __proto__ never drop or collide
  const merged = new Map<string, number>();
  let total = 0;
  for (const e of entries) {
    const v = Math.max(0, e.value);
    if (v <= 0) continue;
    merged.set(e.key, (merged.get(e.key) ?? 0) + v);
    total += v;
  }
  if (total <= 0) return Object.create(null) as Record<string, number>;
  const scaled = [...merged.entries()].map(([key, value]) => {
    const exact = (value / total) * 1000;
    const floor = Math.floor(exact);
    return { key, floor, rem: exact - floor };
  });
  let remainder = 1000 - scaled.reduce((acc, item) => acc + item.floor, 0);
  const byRem = [...scaled].sort((a, b) => b.rem - a.rem || a.key.localeCompare(b.key));
  for (let i = 0; i < byRem.length && remainder > 0; i++) {
    byRem[i]!.floor += 1;
    remainder -= 1;
  }
  const out = Object.create(null) as Record<string, number>;
  for (const item of scaled) {
    out[item.key] = item.floor / 10;
  }
  return out;
}

/** D21: Lock cached_share_pct to exact rounded hit_rate_pct while closing write + uncached to exactly 100.0%. */
export function allocateClosedCacheBreakdownTenths(
  cached: number,
  cacheWrite: number,
  uncachedInput: number,
  prompt: number,
): { cachedPct: number; writePct: number; uncachedPct: number } {
  if (prompt <= 0) return { cachedPct: 0, writePct: 0, uncachedPct: 0 };
  const hitTenths = Math.max(0, Math.min(1000, Math.round((cached / prompt) * 1000)));
  const remTenths = Math.max(0, 1000 - hitTenths);
  const wVal = Math.max(0, cacheWrite);
  const uVal = Math.max(0, uncachedInput);
  const remTotal = wVal + uVal;
  if (remTenths === 0 || remTotal <= 0) {
    return { cachedPct: hitTenths / 10, writePct: 0, uncachedPct: remTenths / 10 };
  }
  const exactW = (wVal / remTotal) * remTenths;
  const exactU = (uVal / remTotal) * remTenths;
  let floorW = Math.floor(exactW);
  let floorU = Math.floor(exactU);
  let left = remTenths - floorW - floorU;
  const remW = exactW - floorW;
  const remU = exactU - floorU;
  while (left > 0) {
    if (remW >= remU) {
      floorW += 1;
    } else {
      floorU += 1;
    }
    left -= 1;
  }
  return {
    cachedPct: hitTenths / 10,
    writePct: floorW / 10,
    uncachedPct: floorU / 10,
  };
}

export function ramp(val: number, low: number, high: number): number {
  return Math.max(0, Math.min(100, ((val - low) / Math.max(1e-6, high - low)) * 100));
}
