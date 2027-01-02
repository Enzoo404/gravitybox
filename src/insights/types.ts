import type { InsightCardId } from './constants.js';
import type {
  CacheHitCardData,
  CodingRhythmCardData,
  ComputeValueCardData,
  DevProfileCardData,
  InsightMetricPill,
  ModelMixCardData,
  QuotaValueCardData,
  SessionDepthCardData,
  TokenVelocityCardData,
} from './types-cards.js';

export type { InsightCardId } from './constants.js';
export type * from './types-cards.js';

export type InsightsLocale = 'zh-Hans' | 'en' | string;

export type InsightsRangePreset = '30d' | '90d' | '365d' | 'all';

export type InsightCardGroupId = 'spotlight' | 'efficiency_value' | 'rhythm_experience';

export interface InsightCardGroup {
  id: InsightCardGroupId;
  title: string;
  cards: Array<{
    id: InsightCardId;
    weight: 'hero' | 'wide' | 'standard';
  }>;
}

export interface LedgerScopeRollupAccount {
  account_id: string;
  account_email_lower: string;
  total_tokens: number;
  request_count: number;
}

export interface LedgerScopeRollupEnvironment {
  env_kind: 'local' | 'ssh';
  env_id: string;
  env_label: string;
  total_tokens: number;
  request_count: number;
}

export interface LedgerScopeRollup {
  accounts: LedgerScopeRollupAccount[];
  environments: LedgerScopeRollupEnvironment[];
}

export interface InsightsQueryOptions {
  range?: InsightsRangePreset;
  accountId?: string;
  accountEmail?: string;
  /** Under 'all' account scope, quota_value prefers isolating to the currently signed-in account before falling back to the most active single account. */
  preferredQuotaAccountId?: string;
  preferredQuotaAccountEmail?: string;
  environmentId?: string;
  nowMs?: number;
  locale?: InsightsLocale;
  /** Internal flag for UsageStatsManager to hydrate per-environment totals into available_environments before stripping from public breakdown. */
  includeEnvironmentTotals?: boolean;
  /** Internal flag for UsageStatsManager to hydrate available_accounts/available_environments on large ledgers without running ledger.aggregate(). */
  includeScopeRollup?: boolean;
}

export interface InsightsEnvironmentTotal {
  id: string;
  kind: 'local' | 'ssh';
  total_tokens: number;
  request_count: number;
}

export interface InsightsEnvironmentBreakdown {
  local_tokens: number;
  ssh_tokens: number;
  local_usd: number;
  ssh_usd: number;
  local_share_pct: number;
  ssh_share_pct: number;
  has_ssh_data: boolean;
  offline_ssh_hosts: string[];
  by_environment?: InsightsEnvironmentTotal[];
}

export interface InsightsPreloadedMeta {
  availableYears?: Iterable<number>;
  hasAnySshData?: boolean;
  environmentTotals?: readonly InsightsEnvironmentTotal[];
  priorActiveDates?: Iterable<string>;
  preWindowPromptSessionKeys?: Iterable<string>;
  /** When true and preWindowPromptSessionKeys is a Set, InsightsAccumulator takes ownership without cloning. */
  takePreWindowSessionKeysOwnership?: boolean;
  accountIdentityPairs?: Iterable<readonly [string, string]>;
  accountIdentityPairsComplete?: boolean;
  quotaSnapshotCounts?: {
    totalSnapshotCount: number;
    filteredLowSampleCount: number;
  };
  /** When true, input events are streamed grouped by (env_kind, env_id, baseSessionKey) so completed sessions can be reduced and freed immediately (O(1) memory). */
  streamOrderedBySessionGroup?: boolean;
  /** Internal optimization for AnnualReportAccumulator: skip storing per-session event sequences unused by annual slides. */
  skipSessionEvents?: boolean;
  /** Internal optimization for AnnualReportAccumulator: skip populating envWindowTotals unused by annual slides. */
  skipEnvironmentWindowTotals?: boolean;
}

export interface InsightEventSample {
  timestamp: number;
  timestamp_kind?: 'start' | 'end';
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
  /** Optional pre-computed canonical session group key (`${envScope}\0${baseKey}` or `''`) projected by SQLite. */
  session_group_key?: string;
  turn_index?: number | null;
  turn_active_seconds?: number | null;
  turn_tool_calls?: number | null;
  source_id: string;
  db_file: string;
  usd: number;
  priced: boolean;
  cache_saved_usd: number;
  // v2 optional enriched fields (populated by usage-ledger-worker & scanner)
  trajectory_id?: string;
  generation_index?: number | null;
  execution?: string;
  account_type?: 'consumer' | 'enterprise_vertex' | 'unknown';
  cache_read_saved_usd?: number;
  cache_read_premium_usd?: number;
  cache_write_saved_usd?: number;
  cache_write_premium_usd?: number;
  input_usd?: number;
  output_usd?: number;
  cache_read_usd?: number;
  cache_write_usd?: number;
}

export type InsightTakeawayKind = 'highlight' | 'benchmark' | 'tip';

export interface InsightTakeaway {
  id?: string;
  kind: InsightTakeawayKind;
  title: string;
  detail: string;
}

export interface InsightCard<TData = unknown> {
  id: InsightCardId;
  title: string;
  subtitle: string;
  headline_value: string;
  headline_unit: string;
  summary_line: string;
  badge?: string;
  metrics?: InsightMetricPill[];
  insights?: InsightTakeaway[];
  sub_takeaways?: Record<string, string>;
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
  priced_token_pct: number;
  unpriced_tokens: number;
  has_enterprise_vertex: boolean;
  has_consumer_account: boolean;
  timezone_offset_min: number;
  available_years: number[];
  generated_at: number;
  locale: InsightsLocale;
}

export type ReportDataAvailability = 'complete' | 'historical_only' | 'unavailable';

export interface InsightsReport {
  schema_version: 2;
  snapshot_id?: string;
  data_availability?: ReportDataAvailability;
  meta: InsightsReportMeta;
  filters: {
    selected_account_id: string;
    selected_environment_id: string;
    has_ssh_data: boolean;
  };
  environment_breakdown?: InsightsEnvironmentBreakdown;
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
  card_groups: InsightCardGroup[];
  /** Internal rollup attached by worker when includeScopeRollup=true; stripped by UsageStatsManager before public return. */
  _scope_rollup?: LedgerScopeRollup;
}
