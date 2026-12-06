import { getActiveLocale, translate } from './i18n.js';
import { getEffectiveModelDisplayName } from './model-catalog.js';
import { normalizeThinkingEffort, THINKING_EFFORT_SUFFIX_RE } from './model-identity.js';
import type { QuotaCycleSnapshotRow, QuotaCycleWindowKind } from './quota-cycle-snapshots.js';
import { formatLocalDate } from './usage-aggregate.js';

export type InsightsLocale = 'zh-Hans' | 'en' | string;

export type InsightsRangePreset = '30d' | '90d' | '365d' | 'all';

export type InsightCardId =
  | 'quota_value'
  | 'compute_value'
  | 'model_mix'
  | 'cache_hit'
  | 'coding_rhythm'
  | 'token_velocity'
  | 'session_depth'
  | 'dev_profile';

export interface InsightsQueryOptions {
  range?: InsightsRangePreset;
  accountId?: string;
  accountEmail?: string;
  environmentId?: string;
  nowMs?: number;
  locale?: InsightsLocale;
}

export interface InsightEventSample {
  timestamp: number;
  account_id: string;
  account_email_lower: string;
  env_kind: 'local' | 'ssh';
  env_id: string;
  model: string;
  thinking_effort: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  streaming_duration_seconds: number | null;
  ttft_seconds: number | null;
  source_id: string;
  db_file: string;
  usd: number;
  priced: boolean;
  cache_saved_usd: number;
}

export interface QuotaValuePoint {
  snapshot_key: string;
  pool_key: string;
  pool_display_name: string;
  window_kind: QuotaCycleWindowKind;
  subscription_tier: string;
  cycle_start_sec: number;
  cycle_reset_sec: number;
  peak_observed_at: number;
  max_used_pct: number;
  min_remaining_pct: number;
  pool_usd: number;
  pool_tokens: number;
  cache_rate_pct: number | null;
  implied_full_usd: number | null;
  implied_full_tokens: number;
  is_rough: boolean;
  is_partial_pricing: boolean;
  date_label: string;
}

export interface QuotaValueSeries {
  pool_key: string;
  pool_display_name: string;
  window_kind: QuotaCycleWindowKind;
  subscription_tier: string;
  points: QuotaValuePoint[];
  avg_implied_full_usd: number | null;
  latest_implied_full_usd: number | null;
  delta_pct: number | null;
}

export interface QuotaValueCardData {
  status: 'ready' | 'collecting' | 'empty';
  valid_cycle_count: number;
  total_snapshot_count: number;
  filtered_low_sample_count: number;
  min_used_pct_threshold: number;
  series: QuotaValueSeries[];
}

export interface ComputeValueBucket {
  key: string;
  label: string;
  usd: number;
  cache_saved_usd: number;
  gross_usd: number;
  tokens: number;
  requests: number;
}

export interface ComputeValueCardData {
  granularity: 'day' | 'week' | 'month';
  total_usd: number;
  total_cache_saved_usd: number;
  total_gross_usd: number;
  cache_save_pct: number;
  peak_bucket: ComputeValueBucket | null;
  buckets: ComputeValueBucket[];
}

export interface ModelMixEntry {
  model: string;
  display_name: string;
  tokens: number;
  requests: number;
  usd: number;
  share_pct: number;
}

export interface ModelMixTrendBucket {
  key: string;
  label: string;
  total_tokens: number;
  shares: Record<string, number>;
}

export interface EffortShareEntry {
  effort: string;
  requests: number;
  tokens: number;
  share_pct: number;
}

export interface ModelMixCardData {
  top_models: ModelMixEntry[];
  trend_granularity: 'week' | 'month';
  trend_models: string[];
  trend_buckets: ModelMixTrendBucket[];
  effort_breakdown: EffortShareEntry[];
}

export interface CacheHitBucket {
  key: string;
  label: string;
  hit_rate_pct: number;
  cached_tokens: number;
  prompt_tokens: number;
  requests: number;
}

export interface CacheHitModelEntry {
  model: string;
  display_name: string;
  hit_rate_pct: number;
  cached_tokens: number;
  prompt_tokens: number;
  requests: number;
}

export interface CacheHitCardData {
  overall_hit_rate_pct: number;
  high_hit_request_pct: number;
  total_cached_tokens: number;
  total_prompt_tokens: number;
  total_cache_write_tokens: number;
  buckets: CacheHitBucket[];
  by_model: CacheHitModelEntry[];
}

export interface CodingRhythmDayBucket {
  date: string;
  requests: number;
  tokens: number;
}

export interface CodingRhythmCardData {
  total_requests: number;
  active_days: number;
  longest_streak_days: number;
  current_streak_days: number;
  peak_day: { date: string; requests: number; tokens: number } | null;
  peak_hour: number | null;
  peak_hour_window: string;
  latest_night_time: string | null;
  hourly_requests: number[]; // length 24
  hourly_tokens: number[]; // length 24
  heatmap_requests: number[][]; // 7 (Sun=0..Sat=6) x 24
  daily: CodingRhythmDayBucket[];
}

export interface VelocityBucket {
  key: string;
  label: string;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  sample_count: number;
}

export interface VelocityModelEntry {
  model: string;
  display_name: string;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  sample_count: number;
  output_tokens: number;
}

export interface TokenVelocityCardData {
  avg_tps: number | null;
  median_ttft_sec: number | null;
  sample_count: number;
  total_streaming_seconds: number;
  buckets: VelocityBucket[];
  by_model: VelocityModelEntry[];
}

export interface SessionDepthBucket {
  id: 'short' | 'medium' | 'long' | 'deep';
  min_turns: number;
  max_turns: number | null;
  sessions: number;
  share_pct: number;
}

export interface SessionDepthCardData {
  total_sessions: number;
  avg_turns_per_session: number;
  avg_tokens_per_session: number;
  longest_session: {
    turns: number;
    tokens: number;
    usd: number;
    date: string;
    top_model: string;
    env_kind: 'local' | 'ssh';
  } | null;
  distribution: SessionDepthBucket[];
  environment_share: {
    has_ssh: boolean;
    local_tokens: number;
    ssh_tokens: number;
    local_requests: number;
    ssh_requests: number;
    local_share_pct: number;
    ssh_share_pct: number;
    ssh_host_count: number;
  };
}

export type DevProfileArchetypeId =
  | 'night_builder'
  | 'cache_architect'
  | 'deep_reasoner'
  | 'marathon_debugger'
  | 'multi_host_engineer'
  | 'high_velocity_shipper'
  | 'polyglot_orchestrator'
  | 'steady_craftsman';

export interface DevProfileHighlight {
  id: string;
  label: string;
  value: string;
  detail: string;
}

export interface DevProfileCardData {
  archetype_id: DevProfileArchetypeId;
  archetype_title: string;
  archetype_tagline: string;
  traits: string[];
  estimated_code_lines: number;
  estimated_doc_words: number;
  highlights: DevProfileHighlight[];
}

export interface InsightCard<TData = unknown> {
  id: InsightCardId;
  title: string;
  subtitle: string;
  headline_value: string;
  headline_unit: string;
  summary_line: string;
  sparkline: number[];
  narrative: string[];
  has_data: boolean;
  data: TData;
}

export interface InsightsReportMeta {
  range: InsightsRangePreset;
  start_date: string | null;
  end_date: string | null;
  actual_start_date: string | null;
  actual_end_date: string | null;
  covered_days: number;
  active_days: number;
  total_requests: number;
  total_tokens: number;
  total_output_tokens: number;
  total_usd: number;
  total_cache_saved_usd: number;
  available_years: number[];
  generated_at: number;
  locale: InsightsLocale;
}

export interface InsightsReport {
  meta: InsightsReportMeta;
  filters: {
    selected_account_id: string;
    selected_environment_id: string;
    has_ssh_data: boolean;
  };
  cards: {
    quota_value: InsightCard<QuotaValueCardData>;
    compute_value: InsightCard<ComputeValueCardData>;
    model_mix: InsightCard<ModelMixCardData>;
    cache_hit: InsightCard<CacheHitCardData>;
    coding_rhythm: InsightCard<CodingRhythmCardData>;
    token_velocity: InsightCard<TokenVelocityCardData>;
    session_depth: InsightCard<SessionDepthCardData>;
    dev_profile: InsightCard<DevProfileCardData>;
  };
  card_order: InsightCardId[];
}

export const INSIGHT_CARD_ORDER: InsightCardId[] = [
  'quota_value',
  'compute_value',
  'model_mix',
  'cache_hit',
  'coding_rhythm',
  'token_velocity',
  'session_depth',
  'dev_profile',
];

export const QUOTA_VALUE_MIN_USED_PCT = 10;
export const QUOTA_VALUE_ROUGH_MAX_USED_PCT = 20;

const CLAUDE_POOL_OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/;
const ORCHESTRATOR_META_RE = /(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])/;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[-_\s]*[0-9]+(?:\.[0-9]+)?[-_\s]+([a-z0-9][a-z0-9-]*)$/;
const GENERIC_GEMINI_TIER_TOKENS = new Set([
  'pro', 'flash', 'ultra', 'nano', 'lite', 'default', 'exp', 'preview', 'trial',
  'high', 'low', 'medium', 'minimal', 'max', 'thinking',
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
  if (match?.[1]) {
    const codename = match[1].trim();
    const codenameTokens = codename.split(/[-\s]+/).filter(Boolean);
    if (
      codename.length >= 3 &&
      codenameTokens.length > 0 &&
      !codenameTokens.every(tok => GENERIC_GEMINI_TIER_TOKENS.has(tok))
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
 * 与前端 QuotaEquivalenceCalculator / usage-cycles.ts 1:1 对齐的模型-配额池匹配器。
 */
export function modelMatchesInsightQuotaPool(
  poolKey: string,
  modelName: string,
  hints?: { includedSubfamilies?: readonly string[]; excludedSubfamilies?: readonly string[] },
): boolean {
  const haystack = (modelName ?? '').toLowerCase();
  if (!haystack.trim()) return false;
  if (ORCHESTRATOR_META_RE.test(haystack)) return false;

  const fk = poolKey.trim().toLowerCase();
  if (!fk || fk === 'all') return true;

  const compactHaystack = haystack.replace(/[^a-z0-9]+/g, '');
  for (const sub of hints?.excludedSubfamilies ?? []) {
    if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) return false;
  }
  for (const sub of hints?.includedSubfamilies ?? []) {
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
 * 从锁定单价计算单条事件的保守缓存节省美元金额（扣除缓存写入溢价，下限为 0）。
 */
export function computeEventCacheSavedUsd(
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: { input?: unknown; cached?: unknown; cacheWrite?: unknown } | null | undefined,
): number {
  if (!unitPrice || typeof unitPrice !== 'object') return 0;
  const inputRate = typeof unitPrice.input === 'number' && Number.isFinite(unitPrice.input) ? unitPrice.input : NaN;
  const cachedRate = typeof unitPrice.cached === 'number' && Number.isFinite(unitPrice.cached) ? unitPrice.cached : NaN;
  if (!Number.isFinite(inputRate) || !Number.isFinite(cachedRate) || cachedTokens <= 0) return 0;
  if (inputRate <= cachedRate) return 0;
  const grossSaved = (cachedTokens * (inputRate - cachedRate)) / 1_000_000;
  const writeRate = typeof unitPrice.cacheWrite === 'number' && Number.isFinite(unitPrice.cacheWrite) ? unitPrice.cacheWrite : inputRate;
  const writePremium = cacheWriteTokens > 0 && writeRate > inputRate
    ? (cacheWriteTokens * (writeRate - inputRate)) / 1_000_000
    : 0;
  return Math.max(0, grossSaved - writePremium);
}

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

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function weekKeyFromSec(sec: number): { key: string; label: string } {
  const d = new Date(sec * 1000);
  const day = d.getDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - diffToMon);
  const key = `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
  return { key, label: `${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}` };
}

function monthKeyFromSec(sec: number): { key: string; label: string } {
  const d = new Date(sec * 1000);
  const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  return { key, label: key };
}

function dayKeyFromSec(sec: number): { key: string; label: string } {
  const d = new Date(sec * 1000);
  const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return { key, label: `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function formatUsd(usd: number): string {
  if (usd >= 1000) return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (usd >= 100) return `$${usd.toFixed(1)}`;
  return `$${usd.toFixed(2)}`;
}

function normalizeModelBase(rawModel: string): string {
  const stripped = (rawModel || '').replace(THINKING_EFFORT_SUFFIX_RE, '').trim();
  return stripped || rawModel || 'unknown';
}

function resolveDisplayModelName(baseModel: string): string {
  return getEffectiveModelDisplayName(baseModel) || baseModel;
}

function computeStreaks(sortedDates: string[], todayDate: string): { longest: number; current: number } {
  if (sortedDates.length === 0) return { longest: 0, current: 0 };
  const toDayNum = (iso: string): number => {
    const parts = iso.split('-').map(Number);
    return Math.floor(Date.UTC(parts[0]!, (parts[1]! - 1), parts[2]!) / 86_400_000);
  };
  const nums = sortedDates.map(toDayNum);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! === nums[i - 1]! + 1) {
      run += 1;
      if (run > longest) longest = run;
    } else if (nums[i]! > nums[i - 1]! + 1) {
      run = 1;
    }
  }
  const todayNum = toDayNum(todayDate);
  const lastNum = nums[nums.length - 1]!;
  let current = 0;
  if (todayNum - lastNum <= 1) {
    current = 1;
    for (let i = nums.length - 2; i >= 0; i--) {
      if (nums[i]! === nums[i + 1]! - 1) current += 1;
      else break;
    }
  }
  return { longest, current };
}

function downsampleSparkline(values: number[], maxPoints = 20): number[] {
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

function formatHourWindow(hour: number): string {
  const next = (hour + 1) % 24;
  return `${pad2(hour)}:00–${pad2(next)}:00`;
}

function normalizeSubscriptionTierLabel(raw: string): string {
  const clean = (raw || '').trim();
  if (!clean) return 'STANDARD';
  const upper = clean.toUpperCase();
  if (upper.includes('ULTRA')) return 'ULTRA';
  if (upper.includes('ENTERPRISE')) return 'ENTERPRISE';
  if (upper.includes('PRO') || upper.includes('PREMIUM')) return 'PRO';
  if (upper.includes('FREE') || upper.includes('STARTER') || upper.includes('TRIAL')) return 'FREE';
  return upper;
}

interface ActiveCycleMatcher {
  snapshot: QuotaCycleSnapshotRow;
  accountId: string;
  accountEmailLower: string;
  poolUsd: number;
  poolTokens: number;
  poolInputTokens: number;
  poolCacheReadTokens: number;
  poolCacheWriteTokens: number;
  hasUnpriced: boolean;
  hasPriced: boolean;
}

/**
 * 单趟流式洞察聚合器：可在 Worker 线程内以 O(buckets + sessions) 低内存完成超大账本聚合。
 */
export class InsightsAccumulator {
  private readonly range: InsightsRangePreset;
  private readonly nowMs: number;
  private readonly nowSec: number;
  private readonly locale: InsightsLocale;
  private readonly startSec: number | null;
  private readonly endExclusiveSec: number;
  private readonly startDate: string | null;
  private readonly endDate: string;
  private readonly filterAccountId: string;
  private readonly filterAccountEmailLower: string;
  private readonly filterEnvId: string;
  private readonly granularity: 'day' | 'week' | 'month';
  private readonly trendGranularity: 'week' | 'month';

  private readonly availableYears = new Set<number>();
  private hasAnySshData = false;

  private totalRequests = 0;
  private totalTokens = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedTokens = 0;
  private totalCacheWriteTokens = 0;
  private totalUsd = 0;
  private totalCacheSavedUsd = 0;
  private highCacheHitRequests = 0;
  private minTs = Infinity;
  private maxTs = 0;

  private readonly computeBuckets = new Map<string, ComputeValueBucket>();
  private readonly dailyMap = new Map<string, CodingRhythmDayBucket>();
  private readonly modelTotals = new Map<string, { tokens: number; requests: number; usd: number; cached: number; prompt: number; speedOutput: number; speedDur: number; speedSamples: number; ttfts: number[] }>();
  private readonly modelTrendBuckets = new Map<string, { label: string; total: number; byModel: Map<string, number> }>();
  private readonly effortMap = new Map<string, { requests: number; tokens: number }>();
  private readonly cacheBuckets = new Map<string, { label: string; cached: number; prompt: number; requests: number }>();
  private readonly velocityBuckets = new Map<string, { label: string; speedOutput: number; speedDur: number; sampleCount: number; ttfts: number[] }>();

  private readonly hourlyRequests = new Array<number>(24).fill(0);
  private readonly hourlyTokens = new Array<number>(24).fill(0);
  private readonly heatmapRequests: number[][] = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  private latestNightMinutes = -1; // 0..359 (00:00..05:59)
  private latestNightTime: string | null = null;

  private totalSpeedOutput = 0;
  private totalSpeedDuration = 0;
  private totalSpeedSamples = 0;
  private readonly allTtfts: number[] = [];

  private readonly sessions = new Map<string, { turns: number; tokens: number; usd: number; lastTs: number; envKind: 'local' | 'ssh'; modelTokens: Map<string, number> }>();
  private localTokens = 0;
  private sshTokens = 0;
  private localRequests = 0;
  private sshRequests = 0;
  private readonly sshHostIds = new Set<string>();

  private readonly cycleMatchers: ActiveCycleMatcher[] = [];
  private totalSnapshotCount = 0;
  private filteredLowSampleCount = 0;

  constructor(options: InsightsQueryOptions = {}, snapshots: readonly QuotaCycleSnapshotRow[] = []) {
    this.range = options.range ?? '90d';
    this.nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
    this.nowSec = Math.floor(this.nowMs / 1000);
    this.locale = options.locale ?? getActiveLocale();
    const bounds = resolveInsightsWindowBounds(this.range, this.nowMs);
    this.startSec = bounds.startSec;
    this.endExclusiveSec = bounds.endExclusiveSec;
    this.startDate = bounds.startDate;
    this.endDate = bounds.endDate;
    this.filterAccountId = (options.accountId ?? 'all').trim() || 'all';
    this.filterAccountEmailLower = (options.accountEmail ?? '').trim().toLowerCase();
    this.filterEnvId = (options.environmentId ?? 'all').trim() || 'all';
    this.granularity = this.range === '30d' ? 'day' : this.range === '90d' ? 'week' : 'month';
    this.trendGranularity = this.range === '30d' || this.range === '90d' ? 'week' : 'month';

    for (const snap of snapshots) {
      if (!this.matchesAccountFilter(snap.account_id, snap.account_email_lower)) continue;
      if (this.filterEnvId !== 'all') {
        if (this.filterEnvId === 'local' && snap.environment_kind !== 'local') continue;
        if (this.filterEnvId === 'ssh' && snap.environment_kind !== 'ssh') continue;
        if (this.filterEnvId !== 'local' && this.filterEnvId !== 'ssh' && snap.environment_id !== this.filterEnvId) continue;
      }
      if (this.startSec !== null && snap.cycle_reset_sec < this.startSec) continue;
      if (snap.cycle_start_sec >= this.endExclusiveSec) continue;
      this.totalSnapshotCount += 1;
      if (snap.max_used_pct < QUOTA_VALUE_MIN_USED_PCT) {
        this.filteredLowSampleCount += 1;
        continue;
      }
      this.cycleMatchers.push({
        snapshot: snap,
        accountId: snap.account_id.trim(),
        accountEmailLower: snap.account_email_lower.trim().toLowerCase(),
        poolUsd: 0,
        poolTokens: 0,
        poolInputTokens: 0,
        poolCacheReadTokens: 0,
        poolCacheWriteTokens: 0,
        hasUnpriced: false,
        hasPriced: false,
      });
    }
  }

  private matchesAccountFilter(accountId: string, accountEmailLower: string): boolean {
    if (this.filterAccountId === 'all' && !this.filterAccountEmailLower) return true;
    if (this.filterAccountId === 'unattributed') {
      return !accountId && !accountEmailLower;
    }
    if (this.filterAccountId && this.filterAccountId !== 'all' && accountId && accountId === this.filterAccountId) {
      return true;
    }
    const targetEmail = this.filterAccountEmailLower || (this.filterAccountId.includes('@') ? this.filterAccountId.toLowerCase() : '');
    if (targetEmail && accountEmailLower && accountEmailLower === targetEmail) {
      return true;
    }
    return false;
  }

  private matchesEnvironmentFilter(envKind: 'local' | 'ssh', envId: string): boolean {
    if (this.filterEnvId === 'all') return true;
    if (this.filterEnvId === 'local') return envKind === 'local';
    if (this.filterEnvId === 'ssh') return envKind === 'ssh';
    return envId === this.filterEnvId;
  }

  public addEvent(ev: InsightEventSample): void {
    if (!Number.isFinite(ev.timestamp) || ev.timestamp <= 0) return;
    const d = new Date(ev.timestamp * 1000);
    const year = d.getFullYear();
    if (year >= 2020 && year <= 2100) {
      this.availableYears.add(year);
    }
    if (ev.env_kind === 'ssh') {
      this.hasAnySshData = true;
    }

    // First feed quota cycle matchers (cycle_start_sec may precede range start by up to 7d)
    for (const matcher of this.cycleMatchers) {
      const snap = matcher.snapshot;
      if (ev.timestamp < snap.cycle_start_sec || ev.timestamp > snap.peak_observed_at) continue;
      const sameAccount =
        (matcher.accountEmailLower && ev.account_email_lower && matcher.accountEmailLower === ev.account_email_lower)
        || (matcher.accountId && ev.account_id && matcher.accountId === ev.account_id);
      if (!sameAccount) continue;
      if (
        !modelMatchesInsightQuotaPool(snap.pool_key, ev.model, {
          includedSubfamilies: snap.included_subfamilies,
          excludedSubfamilies: snap.excluded_subfamilies,
        })
      ) {
        continue;
      }
      matcher.poolTokens += ev.total_tokens;
      matcher.poolInputTokens += ev.input_tokens;
      matcher.poolCacheReadTokens += ev.cached_tokens;
      matcher.poolCacheWriteTokens += ev.cache_write_tokens;
      if (ev.priced) {
        matcher.poolUsd += ev.usd;
        matcher.hasPriced = true;
      } else {
        matcher.hasUnpriced = true;
      }
    }

    if (!this.matchesAccountFilter(ev.account_id, ev.account_email_lower)) return;
    if (!this.matchesEnvironmentFilter(ev.env_kind, ev.env_id)) return;
    if (this.startSec !== null && ev.timestamp < this.startSec) return;
    if (ev.timestamp >= this.endExclusiveSec) return;

    this.totalRequests += 1;
    this.totalTokens += ev.total_tokens;
    this.totalInputTokens += ev.input_tokens;
    this.totalOutputTokens += ev.output_tokens;
    this.totalCachedTokens += ev.cached_tokens;
    this.totalCacheWriteTokens += ev.cache_write_tokens;
    this.totalUsd += ev.usd;
    this.totalCacheSavedUsd += ev.cache_saved_usd;
    if (ev.timestamp < this.minTs) this.minTs = ev.timestamp;
    if (ev.timestamp > this.maxTs) this.maxTs = ev.timestamp;

    const promptTokens = ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
    if (promptTokens > 0 && (ev.cached_tokens / promptTokens) >= 0.75) {
      this.highCacheHitRequests += 1;
    }

    const bucketInfo = this.granularity === 'day'
      ? dayKeyFromSec(ev.timestamp)
      : this.granularity === 'week'
        ? weekKeyFromSec(ev.timestamp)
        : monthKeyFromSec(ev.timestamp);
    let cb = this.computeBuckets.get(bucketInfo.key);
    if (!cb) {
      cb = { key: bucketInfo.key, label: bucketInfo.label, usd: 0, cache_saved_usd: 0, gross_usd: 0, tokens: 0, requests: 0 };
      this.computeBuckets.set(bucketInfo.key, cb);
    }
    cb.usd += ev.usd;
    cb.cache_saved_usd += ev.cache_saved_usd;
    cb.gross_usd += ev.usd + ev.cache_saved_usd;
    cb.tokens += ev.total_tokens;
    cb.requests += 1;

    let cacheB = this.cacheBuckets.get(bucketInfo.key);
    if (!cacheB) {
      cacheB = { label: bucketInfo.label, cached: 0, prompt: 0, requests: 0 };
      this.cacheBuckets.set(bucketInfo.key, cacheB);
    }
    cacheB.cached += ev.cached_tokens;
    cacheB.prompt += promptTokens;
    cacheB.requests += 1;

    // Daily rhythm & 7x24 heatmap
    const dayKey = dayKeyFromSec(ev.timestamp).key;
    let dayRow = this.dailyMap.get(dayKey);
    if (!dayRow) {
      dayRow = { date: dayKey, requests: 0, tokens: 0 };
      this.dailyMap.set(dayKey, dayRow);
    }
    dayRow.requests += 1;
    dayRow.tokens += ev.total_tokens;

    const hour = d.getHours();
    const dow = d.getDay();
    this.hourlyRequests[hour]! += 1;
    this.hourlyTokens[hour]! += ev.total_tokens;
    this.heatmapRequests[dow]![hour]! += 1;
    if (hour >= 0 && hour < 6) {
      const mins = hour * 60 + d.getMinutes();
      if (mins > this.latestNightMinutes) {
        this.latestNightMinutes = mins;
        this.latestNightTime = `${pad2(hour)}:${pad2(d.getMinutes())}`;
      }
    }

    // Model mix & effort
    const baseModel = normalizeModelBase(ev.model);
    let mRow = this.modelTotals.get(baseModel);
    if (!mRow) {
      mRow = { tokens: 0, requests: 0, usd: 0, cached: 0, prompt: 0, speedOutput: 0, speedDur: 0, speedSamples: 0, ttfts: [] };
      this.modelTotals.set(baseModel, mRow);
    }
    mRow.tokens += ev.total_tokens;
    mRow.requests += 1;
    mRow.usd += ev.usd;
    mRow.cached += ev.cached_tokens;
    mRow.prompt += promptTokens;

    const trendInfo = this.trendGranularity === 'week' ? weekKeyFromSec(ev.timestamp) : monthKeyFromSec(ev.timestamp);
    let tBucket = this.modelTrendBuckets.get(trendInfo.key);
    if (!tBucket) {
      tBucket = { label: trendInfo.label, total: 0, byModel: new Map() };
      this.modelTrendBuckets.set(trendInfo.key, tBucket);
    }
    tBucket.total += ev.total_tokens;
    tBucket.byModel.set(baseModel, (tBucket.byModel.get(baseModel) ?? 0) + ev.total_tokens);

    const effort = normalizeThinkingEffort(ev.thinking_effort) ?? 'default';
    let eRow = this.effortMap.get(effort);
    if (!eRow) {
      eRow = { requests: 0, tokens: 0 };
      this.effortMap.set(effort, eRow);
    }
    eRow.requests += 1;
    eRow.tokens += ev.total_tokens;

    // Velocity & TTFT
    const validSpeed =
      typeof ev.streaming_duration_seconds === 'number'
      && Number.isFinite(ev.streaming_duration_seconds)
      && ev.streaming_duration_seconds > 0.05
      && ev.output_tokens > 0;
    const validTtft =
      typeof ev.ttft_seconds === 'number'
      && Number.isFinite(ev.ttft_seconds)
      && ev.ttft_seconds >= 0
      && ev.ttft_seconds <= 600;
    if (validSpeed || validTtft) {
      let vBucket = this.velocityBuckets.get(bucketInfo.key);
      if (!vBucket) {
        vBucket = { label: bucketInfo.label, speedOutput: 0, speedDur: 0, sampleCount: 0, ttfts: [] };
        this.velocityBuckets.set(bucketInfo.key, vBucket);
      }
      if (validSpeed) {
        const dur = ev.streaming_duration_seconds!;
        this.totalSpeedOutput += ev.output_tokens;
        this.totalSpeedDuration += dur;
        this.totalSpeedSamples += 1;
        mRow.speedOutput += ev.output_tokens;
        mRow.speedDur += dur;
        mRow.speedSamples += 1;
        vBucket.speedOutput += ev.output_tokens;
        vBucket.speedDur += dur;
        vBucket.sampleCount += 1;
      }
      if (validTtft) {
        const ttft = ev.ttft_seconds!;
        if (this.allTtfts.length < 50_000) this.allTtfts.push(ttft);
        if (mRow.ttfts.length < 10_000) mRow.ttfts.push(ttft);
        if (vBucket.ttfts.length < 5_000) vBucket.ttfts.push(ttft);
      }
    }

    // Session depth & multi-host footprint
    const sessionKey = (ev.source_id || ev.db_file || `day:${dayKey}`).trim();
    let sess = this.sessions.get(sessionKey);
    if (!sess) {
      sess = { turns: 0, tokens: 0, usd: 0, lastTs: ev.timestamp, envKind: ev.env_kind, modelTokens: new Map() };
      this.sessions.set(sessionKey, sess);
    }
    sess.turns += 1;
    sess.tokens += ev.total_tokens;
    sess.usd += ev.usd;
    if (ev.timestamp > sess.lastTs) sess.lastTs = ev.timestamp;
    sess.modelTokens.set(baseModel, (sess.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);

    if (ev.env_kind === 'ssh') {
      this.sshTokens += ev.total_tokens;
      this.sshRequests += 1;
      if (ev.env_id) this.sshHostIds.add(ev.env_id);
    } else {
      this.localTokens += ev.total_tokens;
      this.localRequests += 1;
    }
  }

  private t(key: string, params?: Record<string, string | number>, fallback = ''): string {
    return translate(this.locale, key, params, { namespace: 'backend', fallback: fallback || key });
  }

  public finalize(): InsightsReport {
    const sortedDays = [...this.dailyMap.keys()].sort();
    const actualStartDate = Number.isFinite(this.minTs) ? formatLocalDate(new Date(this.minTs * 1000)) : null;
    const actualEndDate = this.maxTs > 0 ? formatLocalDate(new Date(this.maxTs * 1000)) : null;
    const coveredDays = actualStartDate && actualEndDate
      ? Math.max(1, Math.floor((Date.parse(actualEndDate) - Date.parse(actualStartDate)) / 86_400_000) + 1)
      : 0;

    const quotaCard = this.buildQuotaValueCard();
    const computeCard = this.buildComputeValueCard();
    const modelCard = this.buildModelMixCard();
    const cacheCard = this.buildCacheHitCard();
    const rhythmCard = this.buildCodingRhythmCard(sortedDays);
    const velocityCard = this.buildTokenVelocityCard();
    const sessionCard = this.buildSessionDepthCard();
    const profileCard = this.buildDevProfileCard({
      compute: computeCard.data,
      models: modelCard.data,
      cache: cacheCard.data,
      rhythm: rhythmCard.data,
      sessions: sessionCard.data,
    });

    const availableYears = [...this.availableYears].sort((a, b) => b - a);
    return {
      meta: {
        range: this.range,
        start_date: this.startDate,
        end_date: this.endDate,
        actual_start_date: actualStartDate,
        actual_end_date: actualEndDate,
        covered_days: coveredDays,
        active_days: sortedDays.length,
        total_requests: this.totalRequests,
        total_tokens: this.totalTokens,
        total_output_tokens: this.totalOutputTokens,
        total_usd: round2(this.totalUsd),
        total_cache_saved_usd: round2(this.totalCacheSavedUsd),
        available_years: availableYears,
        generated_at: this.nowSec,
        locale: this.locale,
      },
      filters: {
        selected_account_id: this.filterAccountId,
        selected_environment_id: this.filterEnvId,
        has_ssh_data: this.hasAnySshData,
      },
      cards: {
        quota_value: quotaCard,
        compute_value: computeCard,
        model_mix: modelCard,
        cache_hit: cacheCard,
        coding_rhythm: rhythmCard,
        token_velocity: velocityCard,
        session_depth: sessionCard,
        dev_profile: profileCard,
      },
      card_order: [...INSIGHT_CARD_ORDER],
    };
  }

  private buildQuotaValueCard(): InsightCard<QuotaValueCardData> {
    const validPoints: QuotaValuePoint[] = [];
    for (const m of this.cycleMatchers) {
      if (m.poolTokens <= 0) continue;
      const usedFrac = m.snapshot.max_used_pct / 100;
      if (!Number.isFinite(usedFrac) || usedFrac <= 0) continue;
      const prompt = m.poolInputTokens + m.poolCacheReadTokens + m.poolCacheWriteTokens;
      const cacheRatePct = prompt > 0 ? round1((m.poolCacheReadTokens / prompt) * 100) : null;
      const impliedFullTokens = Math.round(m.poolTokens / usedFrac);
      const impliedFullUsd = m.hasPriced ? round2(m.poolUsd / usedFrac) : null;
      const tier = normalizeSubscriptionTierLabel(m.snapshot.subscription_tier);
      validPoints.push({
        snapshot_key: m.snapshot.snapshot_key,
        pool_key: m.snapshot.pool_key,
        pool_display_name: m.snapshot.pool_display_name || m.snapshot.pool_key,
        window_kind: m.snapshot.window_kind,
        subscription_tier: tier,
        cycle_start_sec: m.snapshot.cycle_start_sec,
        cycle_reset_sec: m.snapshot.cycle_reset_sec,
        peak_observed_at: m.snapshot.peak_observed_at,
        max_used_pct: round1(m.snapshot.max_used_pct),
        min_remaining_pct: round1(m.snapshot.min_remaining_pct),
        pool_usd: round2(m.poolUsd),
        pool_tokens: m.poolTokens,
        cache_rate_pct: cacheRatePct,
        implied_full_usd: impliedFullUsd,
        implied_full_tokens: impliedFullTokens,
        is_rough: m.snapshot.max_used_pct < QUOTA_VALUE_ROUGH_MAX_USED_PCT,
        is_partial_pricing: m.hasUnpriced && m.hasPriced,
        date_label: dayKeyFromSec(m.snapshot.cycle_reset_sec).label,
      });
    }

    const grouped = new Map<string, QuotaValuePoint[]>();
    for (const pt of validPoints) {
      const key = `${pt.pool_key}|${pt.window_kind}|${pt.subscription_tier}`;
      const arr = grouped.get(key) ?? [];
      arr.push(pt);
      grouped.set(key, arr);
    }

    const series: QuotaValueSeries[] = [];
    for (const [, pts] of grouped.entries()) {
      pts.sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec);
      const pricedPts = pts.filter(p => typeof p.implied_full_usd === 'number' && p.implied_full_usd > 0);
      const avgUsd = pricedPts.length > 0
        ? round2(pricedPts.reduce((s, p) => s + p.implied_full_usd!, 0) / pricedPts.length)
        : null;
      const latestUsd = pricedPts.length > 0 ? pricedPts[pricedPts.length - 1]!.implied_full_usd! : null;
      let deltaPct: number | null = null;
      if (pricedPts.length >= 2) {
        const half = Math.max(1, Math.floor(pricedPts.length / 2));
        const earlyAvg = pricedPts.slice(0, half).reduce((s, p) => s + p.implied_full_usd!, 0) / half;
        const recentSlice = pricedPts.slice(-half);
        const recentAvg = recentSlice.reduce((s, p) => s + p.implied_full_usd!, 0) / recentSlice.length;
        if (earlyAvg > 0.01) {
          deltaPct = round1(((recentAvg - earlyAvg) / earlyAvg) * 100);
        }
      }
      const first = pts[0]!;
      series.push({
        pool_key: first.pool_key,
        pool_display_name: first.pool_display_name,
        window_kind: first.window_kind,
        subscription_tier: first.subscription_tier,
        points: pts,
        avg_implied_full_usd: avgUsd,
        latest_implied_full_usd: latestUsd,
        delta_pct: deltaPct,
      });
    }
    series.sort((a, b) => b.points.length - a.points.length || (a.window_kind === '5h' ? -1 : 1));

    const primary = series[0] ?? null;
    const status: QuotaValueCardData['status'] =
      primary && primary.points.length >= 2
        ? 'ready'
        : validPoints.length > 0 || this.totalSnapshotCount > 0
          ? 'collecting'
          : 'empty';

    const narrative: string[] = [];
    let headlineValue = '—';
    let headlineUnit = '';
    let summaryLine = this.t('insights.quota_value.empty_summary');

    if (status === 'ready' && primary) {
      headlineValue = primary.avg_implied_full_usd !== null ? formatUsd(primary.avg_implied_full_usd) : formatCompactTokens(primary.points[primary.points.length - 1]!.implied_full_tokens);
      headlineUnit = `${primary.pool_display_name} · ${primary.window_kind}`;
      if (primary.delta_pct !== null && Math.abs(primary.delta_pct) >= 5) {
        summaryLine = primary.delta_pct > 0
          ? this.t('insights.quota_value.summary_up', { delta: Math.abs(primary.delta_pct) })
          : this.t('insights.quota_value.summary_down', { delta: Math.abs(primary.delta_pct) });
      } else {
        summaryLine = this.t('insights.quota_value.summary_stable', { count: primary.points.length });
      }
      narrative.push(
        this.t('insights.quota_value.narrative_avg', {
          pool: primary.pool_display_name,
          window: primary.window_kind,
          tier: primary.subscription_tier,
          count: primary.points.length,
          avg: headlineValue,
        }),
      );
      const highCacheLowUsd = primary.points.find(
        p => (p.cache_rate_pct ?? 0) >= 80 && primary.avg_implied_full_usd !== null && (p.implied_full_usd ?? Infinity) < primary.avg_implied_full_usd * 0.85,
      );
      if (highCacheLowUsd) {
        narrative.push(
          this.t('insights.quota_value.narrative_high_cache_note', {
            date: highCacheLowUsd.date_label,
            rate: highCacheLowUsd.cache_rate_pct ?? 80,
          }),
        );
      }
    } else if (status === 'collecting') {
      headlineValue = `${validPoints.length}/2`;
      headlineUnit = this.t('insights.quota_value.cycles_unit');
      summaryLine = this.t('insights.quota_value.collecting_summary', { count: validPoints.length });
      narrative.push(this.t('insights.quota_value.collecting_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
    } else {
      narrative.push(this.t('insights.quota_value.empty_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
    }

    const sparkline = primary
      ? downsampleSparkline(primary.points.map(p => p.implied_full_usd ?? 0))
      : [];

    return {
      id: 'quota_value',
      title: this.t('insights.card.quota_value.title'),
      subtitle: this.t('insights.card.quota_value.subtitle'),
      headline_value: headlineValue,
      headline_unit: headlineUnit,
      summary_line: summaryLine,
      sparkline,
      narrative,
      has_data: status === 'ready',
      data: {
        status,
        valid_cycle_count: validPoints.length,
        total_snapshot_count: this.totalSnapshotCount,
        filtered_low_sample_count: this.filteredLowSampleCount,
        min_used_pct_threshold: QUOTA_VALUE_MIN_USED_PCT,
        series,
      },
    };
  }

  private buildComputeValueCard(): InsightCard<ComputeValueCardData> {
    const buckets = [...this.computeBuckets.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(b => ({
        ...b,
        usd: round2(b.usd),
        cache_saved_usd: round2(b.cache_saved_usd),
        gross_usd: round2(b.gross_usd),
      }));
    const totalUsd = round2(this.totalUsd);
    const totalSaved = round2(this.totalCacheSavedUsd);
    const totalGross = round2(totalUsd + totalSaved);
    const cacheSavePct = totalGross > 0 ? round1((totalSaved / totalGross) * 100) : 0;
    let peak: ComputeValueBucket | null = null;
    for (const b of buckets) {
      if (!peak || b.usd > peak.usd) peak = b;
    }

    const narrative: string[] = [];
    if (this.totalRequests > 0) {
      narrative.push(
        this.t('insights.compute_value.narrative_total', {
          usd: formatUsd(totalUsd),
          saved: formatUsd(totalSaved),
          savePct: cacheSavePct,
        }),
      );
      if (peak && peak.usd > 0) {
        narrative.push(
          this.t('insights.compute_value.narrative_peak', {
            label: peak.label,
            usd: formatUsd(peak.usd),
            tokens: formatCompactTokens(peak.tokens),
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    return {
      id: 'compute_value',
      title: this.t('insights.card.compute_value.title'),
      subtitle: this.t('insights.card.compute_value.subtitle'),
      headline_value: this.totalRequests > 0 ? formatUsd(totalUsd) : '—',
      headline_unit: totalSaved > 0 ? this.t('insights.compute_value.saved_unit', { saved: formatUsd(totalSaved) }) : '',
      summary_line: totalSaved > 0
        ? this.t('insights.compute_value.summary_saved', { saved: formatUsd(totalSaved), pct: cacheSavePct })
        : this.t('insights.compute_value.summary_plain', { tokens: formatCompactTokens(this.totalTokens) }),
      sparkline: downsampleSparkline(buckets.map(b => b.usd)),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        granularity: this.granularity,
        total_usd: totalUsd,
        total_cache_saved_usd: totalSaved,
        total_gross_usd: totalGross,
        cache_save_pct: cacheSavePct,
        peak_bucket: peak,
        buckets,
      },
    };
  }

  private buildModelMixCard(): InsightCard<ModelMixCardData> {
    const entries: ModelMixEntry[] = [...this.modelTotals.entries()]
      .map(([model, stats]) => ({
        model,
        display_name: resolveDisplayModelName(model),
        tokens: stats.tokens,
        requests: stats.requests,
        usd: round2(stats.usd),
        share_pct: this.totalTokens > 0 ? round1((stats.tokens / this.totalTokens) * 100) : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

    const topModels = entries.slice(0, 8);
    const trendModels = entries.slice(0, 4).map(e => e.model);
    const trendSet = new Set(trendModels);
    const trendBuckets: ModelMixTrendBucket[] = [...this.modelTrendBuckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, bucket]) => {
        const shares: Record<string, number> = {};
        let otherTokens = 0;
        for (const [m, tok] of bucket.byModel.entries()) {
          if (trendSet.has(m)) {
            shares[m] = bucket.total > 0 ? round1((tok / bucket.total) * 100) : 0;
          } else {
            otherTokens += tok;
          }
        }
        if (otherTokens > 0 && bucket.total > 0) {
          shares.__other__ = round1((otherTokens / bucket.total) * 100);
        }
        return { key, label: bucket.label, total_tokens: bucket.total, shares };
      });

    const effortBreakdown: EffortShareEntry[] = [...this.effortMap.entries()]
      .map(([effort, stats]) => ({
        effort,
        requests: stats.requests,
        tokens: stats.tokens,
        share_pct: this.totalRequests > 0 ? round1((stats.requests / this.totalRequests) * 100) : 0,
      }))
      .sort((a, b) => b.requests - a.requests);

    const primary = topModels[0] ?? null;
    const highEffort = effortBreakdown.find(e => e.effort === 'high' || e.effort === 'xhigh');
    const narrative: string[] = [];
    if (primary) {
      narrative.push(
        this.t('insights.model_mix.narrative_primary', {
          model: primary.display_name,
          share: primary.share_pct,
          requests: primary.requests,
        }),
      );
      if (highEffort && highEffort.share_pct >= 15) {
        narrative.push(
          this.t('insights.model_mix.narrative_thinking', {
            share: highEffort.share_pct,
          }),
        );
      } else if (topModels.length >= 2) {
        narrative.push(
          this.t('insights.model_mix.narrative_runner_up', {
            count: entries.length,
            second: topModels[1]!.display_name,
            share: topModels[1]!.share_pct,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const sparkline = primary
      ? downsampleSparkline(trendBuckets.map(b => b.shares[primary.model] ?? 0))
      : [];

    return {
      id: 'model_mix',
      title: this.t('insights.card.model_mix.title'),
      subtitle: this.t('insights.card.model_mix.subtitle'),
      headline_value: primary ? primary.display_name : '—',
      headline_unit: primary ? `${primary.share_pct}%` : '',
      summary_line: primary
        ? this.t('insights.model_mix.summary', { count: entries.length, share: primary.share_pct })
        : this.t('insights.common.no_data'),
      sparkline,
      narrative,
      has_data: topModels.length > 0,
      data: {
        top_models: topModels,
        trend_granularity: this.trendGranularity,
        trend_models: trendModels,
        trend_buckets: trendBuckets,
        effort_breakdown: effortBreakdown,
      },
    };
  }

  private buildCacheHitCard(): InsightCard<CacheHitCardData> {
    const totalPrompt = this.totalInputTokens + this.totalCachedTokens + this.totalCacheWriteTokens;
    const overallHit = totalPrompt > 0 ? round1((this.totalCachedTokens / totalPrompt) * 100) : 0;
    const highHitPct = this.totalRequests > 0 ? round1((this.highCacheHitRequests / this.totalRequests) * 100) : 0;
    const buckets: CacheHitBucket[] = [...this.cacheBuckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, b]) => ({
        key,
        label: b.label,
        hit_rate_pct: b.prompt > 0 ? round1((b.cached / b.prompt) * 100) : 0,
        cached_tokens: b.cached,
        prompt_tokens: b.prompt,
        requests: b.requests,
      }));
    const byModel: CacheHitModelEntry[] = [...this.modelTotals.entries()]
      .filter(([, s]) => s.prompt > 0)
      .map(([model, s]) => ({
        model,
        display_name: resolveDisplayModelName(model),
        hit_rate_pct: round1((s.cached / s.prompt) * 100),
        cached_tokens: s.cached,
        prompt_tokens: s.prompt,
        requests: s.requests,
      }))
      .sort((a, b) => b.prompt_tokens - a.prompt_tokens)
      .slice(0, 6);

    const narrative: string[] = [];
    if (totalPrompt > 0) {
      narrative.push(
        this.t('insights.cache_hit.narrative_overall', {
          rate: overallHit,
          highPct: highHitPct,
          cached: formatCompactTokens(this.totalCachedTokens),
        }),
      );
      if (byModel.length >= 2) {
        const best = [...byModel].sort((a, b) => b.hit_rate_pct - a.hit_rate_pct)[0]!;
        narrative.push(
          this.t('insights.cache_hit.narrative_best_model', {
            model: best.display_name,
            rate: best.hit_rate_pct,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    return {
      id: 'cache_hit',
      title: this.t('insights.card.cache_hit.title'),
      subtitle: this.t('insights.card.cache_hit.subtitle'),
      headline_value: totalPrompt > 0 ? `${overallHit}%` : '—',
      headline_unit: totalPrompt > 0 ? formatCompactTokens(this.totalCachedTokens) : '',
      summary_line: totalPrompt > 0
        ? this.t('insights.cache_hit.summary', { highPct: highHitPct })
        : this.t('insights.common.no_data'),
      sparkline: downsampleSparkline(buckets.map(b => b.hit_rate_pct)),
      narrative,
      has_data: totalPrompt > 0,
      data: {
        overall_hit_rate_pct: overallHit,
        high_hit_request_pct: highHitPct,
        total_cached_tokens: this.totalCachedTokens,
        total_prompt_tokens: totalPrompt,
        total_cache_write_tokens: this.totalCacheWriteTokens,
        buckets,
        by_model: byModel,
      },
    };
  }

  private buildCodingRhythmCard(sortedDays: string[]): InsightCard<CodingRhythmCardData> {
    const daily = sortedDays.map(d => this.dailyMap.get(d)!);
    const streaks = computeStreaks(sortedDays, this.endDate);
    let peakDay: { date: string; requests: number; tokens: number } | null = null;
    for (const row of daily) {
      if (!peakDay || row.tokens > peakDay.tokens) {
        peakDay = { date: row.date, requests: row.requests, tokens: row.tokens };
      }
    }
    let peakHour: number | null = null;
    let peakHourReq = 0;
    for (let h = 0; h < 24; h++) {
      if (this.hourlyRequests[h]! > peakHourReq) {
        peakHourReq = this.hourlyRequests[h]!;
        peakHour = h;
      }
    }
    const peakHourWindow = peakHour !== null ? formatHourWindow(peakHour) : '—';

    const narrative: string[] = [];
    if (this.totalRequests > 0) {
      narrative.push(
        this.t('insights.coding_rhythm.narrative_activity', {
          requests: this.totalRequests,
          days: sortedDays.length,
          streak: streaks.longest,
        }),
      );
      if (peakHour !== null) {
        narrative.push(
          this.t('insights.coding_rhythm.narrative_peak_hour', {
            window: peakHourWindow,
            peakDate: peakDay?.date ?? '—',
            peakTokens: formatCompactTokens(peakDay?.tokens ?? 0),
          }),
        );
      }
      if (this.latestNightTime) {
        narrative.push(
          this.t('insights.coding_rhythm.narrative_late_night', {
            time: this.latestNightTime,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    return {
      id: 'coding_rhythm',
      title: this.t('insights.card.coding_rhythm.title'),
      subtitle: this.t('insights.card.coding_rhythm.subtitle'),
      headline_value: this.totalRequests > 0 ? this.totalRequests.toLocaleString('en-US') : '—',
      headline_unit: this.totalRequests > 0 ? this.t('insights.coding_rhythm.streak_unit', { days: streaks.longest }) : '',
      summary_line: peakHour !== null
        ? this.t('insights.coding_rhythm.summary', { window: peakHourWindow, days: sortedDays.length })
        : this.t('insights.common.no_data'),
      sparkline: downsampleSparkline(daily.map(d => d.requests)),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        total_requests: this.totalRequests,
        active_days: sortedDays.length,
        longest_streak_days: streaks.longest,
        current_streak_days: streaks.current,
        peak_day: peakDay,
        peak_hour: peakHour,
        peak_hour_window: peakHourWindow,
        latest_night_time: this.latestNightTime,
        hourly_requests: [...this.hourlyRequests],
        hourly_tokens: [...this.hourlyTokens],
        heatmap_requests: this.heatmapRequests.map(row => [...row]),
        daily,
      },
    };
  }

  private buildTokenVelocityCard(): InsightCard<TokenVelocityCardData> {
    const avgTps = this.totalSpeedDuration > 0
      ? round1(this.totalSpeedOutput / this.totalSpeedDuration)
      : null;
    const medTtft = median(this.allTtfts);
    const medianTtftSec = medTtft !== null ? round2(medTtft) : null;

    const buckets: VelocityBucket[] = [...this.velocityBuckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, b]) => {
        const m = median(b.ttfts);
        return {
          key,
          label: b.label,
          avg_tps: b.speedDur > 0 ? round1(b.speedOutput / b.speedDur) : null,
          median_ttft_sec: m !== null ? round2(m) : null,
          sample_count: b.sampleCount,
        };
      });

    const byModel: VelocityModelEntry[] = [...this.modelTotals.entries()]
      .filter(([, s]) => s.speedSamples > 0 || s.ttfts.length > 0)
      .map(([model, s]) => {
        const m = median(s.ttfts);
        return {
          model,
          display_name: resolveDisplayModelName(model),
          avg_tps: s.speedDur > 0 ? round1(s.speedOutput / s.speedDur) : null,
          median_ttft_sec: m !== null ? round2(m) : null,
          sample_count: s.speedSamples,
          output_tokens: s.speedOutput,
        };
      })
      .sort((a, b) => b.sample_count - a.sample_count)
      .slice(0, 6);

    const narrative: string[] = [];
    if (avgTps !== null) {
      narrative.push(
        this.t('insights.token_velocity.narrative_avg', {
          tps: avgTps,
          samples: this.totalSpeedSamples,
          ttft: medianTtftSec !== null ? `${medianTtftSec}s` : '—',
        }),
      );
      const fastest = [...byModel].filter(m => m.avg_tps !== null).sort((a, b) => b.avg_tps! - a.avg_tps!)[0];
      if (fastest && fastest.avg_tps !== null) {
        narrative.push(
          this.t('insights.token_velocity.narrative_fastest', {
            model: fastest.display_name,
            tps: fastest.avg_tps,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.token_velocity.no_samples'));
    }

    return {
      id: 'token_velocity',
      title: this.t('insights.card.token_velocity.title'),
      subtitle: this.t('insights.card.token_velocity.subtitle'),
      headline_value: avgTps !== null ? `${avgTps}` : '—',
      headline_unit: avgTps !== null ? 'tok/s' : '',
      summary_line: avgTps !== null
        ? this.t('insights.token_velocity.summary', {
            ttft: medianTtftSec !== null ? `${medianTtftSec}s` : '—',
            samples: this.totalSpeedSamples,
          })
        : this.t('insights.token_velocity.no_samples'),
      sparkline: downsampleSparkline(buckets.map(b => b.avg_tps ?? 0)),
      narrative,
      has_data: avgTps !== null || medianTtftSec !== null,
      data: {
        avg_tps: avgTps,
        median_ttft_sec: medianTtftSec,
        sample_count: this.totalSpeedSamples,
        total_streaming_seconds: round1(this.totalSpeedDuration),
        buckets,
        by_model: byModel,
      },
    };
  }

  private buildSessionDepthCard(): InsightCard<SessionDepthCardData> {
    const totalSessions = this.sessions.size;
    let shortCount = 0;
    let medCount = 0;
    let longCount = 0;
    let deepCount = 0;
    let longest: SessionDepthCardData['longest_session'] = null;

    for (const s of this.sessions.values()) {
      if (s.turns <= 3) shortCount += 1;
      else if (s.turns <= 12) medCount += 1;
      else if (s.turns <= 30) longCount += 1;
      else deepCount += 1;

      if (!longest || s.turns > longest.turns || (s.turns === longest.turns && s.tokens > longest.tokens)) {
        let topModel = '';
        let topModelTok = -1;
        for (const [m, tok] of s.modelTokens.entries()) {
          if (tok > topModelTok) {
            topModelTok = tok;
            topModel = resolveDisplayModelName(m);
          }
        }
        longest = {
          turns: s.turns,
          tokens: s.tokens,
          usd: round2(s.usd),
          date: formatLocalDate(new Date(s.lastTs * 1000)),
          top_model: topModel,
          env_kind: s.envKind,
        };
      }
    }

    const avgTurns = totalSessions > 0 ? round1(this.totalRequests / totalSessions) : 0;
    const avgTokens = totalSessions > 0 ? Math.round(this.totalTokens / totalSessions) : 0;
    const pct = (n: number) => (totalSessions > 0 ? round1((n / totalSessions) * 100) : 0);
    const distribution: SessionDepthBucket[] = [
      { id: 'short', min_turns: 1, max_turns: 3, sessions: shortCount, share_pct: pct(shortCount) },
      { id: 'medium', min_turns: 4, max_turns: 12, sessions: medCount, share_pct: pct(medCount) },
      { id: 'long', min_turns: 13, max_turns: 30, sessions: longCount, share_pct: pct(longCount) },
      { id: 'deep', min_turns: 31, max_turns: null, sessions: deepCount, share_pct: pct(deepCount) },
    ];

    const envTotalTok = this.localTokens + this.sshTokens;
    const sshSharePct = envTotalTok > 0 ? round1((this.sshTokens / envTotalTok) * 100) : 0;
    const localSharePct = envTotalTok > 0 ? round1(100 - sshSharePct) : 0;
    const hasSsh = this.sshRequests > 0;

    const narrative: string[] = [];
    if (totalSessions > 0 && longest) {
      narrative.push(
        this.t('insights.session_depth.narrative_overview', {
          sessions: totalSessions,
          avgTurns,
          maxTurns: longest.turns,
          maxTokens: formatCompactTokens(longest.tokens),
        }),
      );
      if (hasSsh) {
        narrative.push(
          this.t('insights.session_depth.narrative_ssh', {
            sshPct: sshSharePct,
            hosts: Math.max(1, this.sshHostIds.size),
          }),
        );
      } else {
        narrative.push(
          this.t('insights.session_depth.narrative_deep_ratio', {
            deepPct: round1(pct(longCount) + pct(deepCount)),
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    return {
      id: 'session_depth',
      title: this.t('insights.card.session_depth.title'),
      subtitle: this.t('insights.card.session_depth.subtitle'),
      headline_value: longest ? `${longest.turns}` : '—',
      headline_unit: longest ? this.t('insights.session_depth.turns_unit') : '',
      summary_line: totalSessions > 0
        ? this.t('insights.session_depth.summary', { avgTurns, sessions: totalSessions })
        : this.t('insights.common.no_data'),
      sparkline: distribution.map(b => b.share_pct),
      narrative,
      has_data: totalSessions > 0,
      data: {
        total_sessions: totalSessions,
        avg_turns_per_session: avgTurns,
        avg_tokens_per_session: avgTokens,
        longest_session: longest,
        distribution,
        environment_share: {
          has_ssh: hasSsh,
          local_tokens: this.localTokens,
          ssh_tokens: this.sshTokens,
          local_requests: this.localRequests,
          ssh_requests: this.sshRequests,
          local_share_pct: localSharePct,
          ssh_share_pct: sshSharePct,
          ssh_host_count: this.sshHostIds.size,
        },
      },
    };
  }

  private buildDevProfileCard(ctx: {
    compute: ComputeValueCardData;
    models: ModelMixCardData;
    cache: CacheHitCardData;
    rhythm: CodingRhythmCardData;
    sessions: SessionDepthCardData;
  }): InsightCard<DevProfileCardData> {
    const nightReq = this.hourlyRequests.slice(0, 5).reduce((a, b) => a + b, 0) + this.hourlyRequests[23]!;
    const nightShare = this.totalRequests > 0 ? nightReq / this.totalRequests : 0;
    const highEffortShare = (ctx.models.effort_breakdown.find(e => e.effort === 'high' || e.effort === 'xhigh')?.share_pct ?? 0) / 100;
    const deepSessionShare =
      ((ctx.sessions.distribution.find(d => d.id === 'deep')?.share_pct ?? 0)
      + (ctx.sessions.distribution.find(d => d.id === 'long')?.share_pct ?? 0)) / 100;
    const avgDailyReq = ctx.rhythm.active_days > 0 ? this.totalRequests / ctx.rhythm.active_days : 0;

    let archetypeId: DevProfileArchetypeId = 'steady_craftsman';
    if (ctx.sessions.environment_share.has_ssh && ctx.sessions.environment_share.ssh_share_pct >= 30) {
      archetypeId = 'multi_host_engineer';
    } else if (nightShare >= 0.25) {
      archetypeId = 'night_builder';
    } else if (ctx.cache.overall_hit_rate_pct >= 78 && ctx.compute.total_cache_saved_usd >= 20) {
      archetypeId = 'cache_architect';
    } else if (highEffortShare >= 0.4) {
      archetypeId = 'deep_reasoner';
    } else if (deepSessionShare >= 0.35 || (ctx.sessions.longest_session?.turns ?? 0) >= 50) {
      archetypeId = 'marathon_debugger';
    } else if (avgDailyReq >= 45) {
      archetypeId = 'high_velocity_shipper';
    } else if (ctx.models.top_models.length >= 3 && (ctx.models.top_models[0]?.share_pct ?? 100) < 55) {
      archetypeId = 'polyglot_orchestrator';
    }

    const title = this.t(`insights.archetype.${archetypeId}.title`);
    const tagline = this.t(`insights.archetype.${archetypeId}.tagline`);

    const traits: string[] = [];
    if (ctx.models.top_models[0]) {
      traits.push(this.t('insights.dev_profile.trait_model', { model: ctx.models.top_models[0].display_name }));
    }
    if (ctx.cache.overall_hit_rate_pct > 0) {
      traits.push(this.t('insights.dev_profile.trait_cache', { rate: ctx.cache.overall_hit_rate_pct }));
    }
    if (ctx.rhythm.peak_hour !== null) {
      traits.push(this.t('insights.dev_profile.trait_peak_hour', { window: ctx.rhythm.peak_hour_window }));
    }
    if (ctx.sessions.environment_share.has_ssh) {
      traits.push(this.t('insights.dev_profile.trait_ssh', { pct: ctx.sessions.environment_share.ssh_share_pct }));
    }

    // Engineering scale anchor: ~12 output tokens ≈ 1 line of code; ~1.5 output tokens ≈ 1 word/char equivalent
    const estimatedCodeLines = Math.round(this.totalOutputTokens / 12);
    const estimatedDocWords = Math.round(this.totalOutputTokens * 0.75);

    const highlights: DevProfileHighlight[] = [
      {
        id: 'total_tokens',
        label: this.t('insights.highlight.total_tokens'),
        value: formatCompactTokens(this.totalTokens),
        detail: this.t('insights.highlight.requests_detail', { count: this.totalRequests }),
      },
      {
        id: 'compute_usd',
        label: this.t('insights.highlight.compute_usd'),
        value: formatUsd(ctx.compute.total_usd),
        detail: ctx.compute.total_cache_saved_usd > 0
          ? this.t('insights.highlight.saved_detail', { saved: formatUsd(ctx.compute.total_cache_saved_usd) })
          : this.t('insights.highlight.active_days_detail', { days: ctx.rhythm.active_days }),
      },
      {
        id: 'longest_streak',
        label: this.t('insights.highlight.longest_streak'),
        value: `${ctx.rhythm.longest_streak_days}`,
        detail: this.t('insights.highlight.days_unit'),
      },
      {
        id: 'peak_day',
        label: this.t('insights.highlight.peak_day'),
        value: ctx.rhythm.peak_day ? formatCompactTokens(ctx.rhythm.peak_day.tokens) : '—',
        detail: ctx.rhythm.peak_day?.date ?? '—',
      },
      {
        id: 'longest_session',
        label: this.t('insights.highlight.longest_session'),
        value: ctx.sessions.longest_session ? `${ctx.sessions.longest_session.turns}` : '—',
        detail: ctx.sessions.longest_session ? formatCompactTokens(ctx.sessions.longest_session.tokens) : '—',
      },
      {
        id: 'code_scale',
        label: this.t('insights.highlight.code_scale'),
        value: formatCompactTokens(estimatedCodeLines),
        detail: this.t('insights.highlight.code_lines_unit'),
      },
    ];

    const narrative: string[] = [];
    if (this.totalRequests > 0) {
      narrative.push(tagline);
      narrative.push(
        this.t('insights.dev_profile.narrative_scale', {
          lines: estimatedCodeLines.toLocaleString('en-US'),
          days: ctx.rhythm.active_days,
        }),
      );
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    return {
      id: 'dev_profile',
      title: this.t('insights.card.dev_profile.title'),
      subtitle: this.t('insights.card.dev_profile.subtitle'),
      headline_value: this.totalRequests > 0 ? title : '—',
      headline_unit: '',
      summary_line: this.totalRequests > 0 ? tagline : this.t('insights.common.no_data'),
      sparkline: downsampleSparkline(this.hourlyRequests),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        archetype_id: archetypeId,
        archetype_title: title,
        archetype_tagline: tagline,
        traits,
        estimated_code_lines: estimatedCodeLines,
        estimated_doc_words: estimatedDocWords,
        highlights,
      },
    };
  }
}

export function computeInsightsReport(
  events: Iterable<InsightEventSample>,
  snapshots: readonly QuotaCycleSnapshotRow[],
  options: InsightsQueryOptions = {},
): InsightsReport {
  const acc = new InsightsAccumulator(options, snapshots);
  for (const ev of events) {
    acc.addEvent(ev);
  }
  return acc.finalize();
}
