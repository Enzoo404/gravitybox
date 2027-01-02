import type { QuotaCycleSnapshotRow } from '../quota-cycle-snapshots.js';
import { formatLocalDate } from '../usage-aggregate.js';
import { INSIGHT_CARD_ORDER } from './constants.js';
import { round1, type LocalDateTimeParts } from './helpers-format.js';
import {
  createReportPublicModelLabelResolver,
  sanitizePublicFilterAccountId,
  sanitizePublicFilterEnvironmentId,
} from './helpers-sanitize.js';
import {
  addEventToState,
  addPreFilteredWindowEventToState,
  seedPriorNightHourMask,
  type IngestedWindowEventMeta,
} from './accumulator-ingest.js';
import { initQuotaMatchers } from './accumulator-quota.js';
import { analyzeOrderedSessions } from './accumulator-sessions.js';
import {
  createInsightsAccumulatorState,
  resolveCachedBaseModel,
  resolveCachedSessionGroupKey,
  translateInsight,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import { buildCacheHitCard } from './card-cache-hit.js';
import { buildCodingRhythmCard } from './card-coding-rhythm.js';
import { buildComputeValueCard } from './card-compute-value.js';
import { buildDevProfileCard } from './card-dev-profile.js';
import { buildModelMixCard } from './card-model-mix.js';
import { buildQuotaValueCard } from './card-quota-value.js';
import { buildSessionDepthCard } from './card-session-depth.js';
import { buildTokenVelocityCard } from './card-token-velocity.js';
import type {
  InsightCardGroup,
  InsightEventSample,
  InsightsEnvironmentBreakdown,
  InsightsEnvironmentTotal,
  InsightsPreloadedMeta,
  InsightsQueryOptions,
  InsightsReport,
} from './types.js';

function buildEnvironmentBreakdown(state: InsightsAccumulatorState): InsightsEnvironmentBreakdown {
  let localTokens = 0;
  let sshTokens = 0;
  const byEnvironment: InsightsEnvironmentTotal[] = [];
  for (const row of state.envWindowTotals.values()) {
    if (row.kind === 'ssh') {
      sshTokens += row.total_tokens;
    } else {
      localTokens += row.total_tokens;
    }
    byEnvironment.push({
      id: row.id,
      kind: row.kind,
      total_tokens: row.total_tokens,
      request_count: row.request_count,
    });
  }
  const total = localTokens + sshTokens;
  const localSharePct = total > 0 ? Math.round((localTokens / total) * 1000) / 10 : 0;
  const sshSharePct = total > 0 ? Math.round((sshTokens / total) * 1000) / 10 : 0;
  return {
    local_tokens: localTokens,
    ssh_tokens: sshTokens,
    local_usd: 0,
    ssh_usd: 0,
    local_share_pct: localSharePct,
    ssh_share_pct: sshSharePct,
    has_ssh_data: state.hasAnySshData || sshTokens > 0,
    offline_ssh_hosts: [],
    ...(state.includeEnvironmentTotals ? { by_environment: byEnvironment } : {}),
  };
}

/**
 * 单趟流式洞察聚合器：可在 Worker 线程内以 O(buckets + sessions) 低内存完成超大账本聚合。
 */
export class InsightsAccumulator {
  private readonly state: InsightsAccumulatorState;

  /** Compatibility accessor for white-box tests inspecting deferred quota queue length. */
  protected get deferredQuotaEvents() {
    return this.state.deferredQuotaEvents;
  }

  constructor(
    options: InsightsQueryOptions = {},
    snapshots: readonly QuotaCycleSnapshotRow[] = [],
    preloadedMeta?: InsightsPreloadedMeta,
  ) {
    this.state = createInsightsAccumulatorState(options, preloadedMeta);
    initQuotaMatchers(this.state, snapshots, preloadedMeta);
  }

  /** Public wrapper exposing the 15-minute bucketed local date/time cache to AnnualReportAccumulator. */
  public resolveDateTimeParts(timestampSec: number): LocalDateTimeParts & { minute: number } {
    return this.state.resolveDateTime(timestampSec);
  }

  /** Instance-memoized session group key resolution (bounded to avoid O(N) memory on 1M-session ledgers). */
  public resolveCachedSessionGroupKey(ev: InsightEventSample): string {
    return resolveCachedSessionGroupKey(this.state, ev);
  }

  /** Instance-memoized base model normalization (typically <=30 distinct models per ledger). */
  public resolveCachedBaseModel(rawModel: string): string {
    return resolveCachedBaseModel(this.state, rawModel);
  }

  public getMinCycleStartSec(): number | null {
    return Number.isFinite(this.state.minCycleStartSec) ? this.state.minCycleStartSec : null;
  }

  public hasActiveCycleMatchers(): boolean {
    return this.state.cycleMatchers.length > 0;
  }

  /** E09: Seed pre-window (22:00-23:59) hour bitmask without counting toward in-window metrics. */
  public seedPriorNightHourMask(timestampSec: number): void {
    seedPriorNightHourMask(this.state, timestampSec);
  }

  /** Merge deferred post-stream pre-window session keys before finalize() when unordered streaming was used. */
  public addPreWindowPromptSessionKeys(keys: Iterable<string>): void {
    for (const key of keys) {
      if (key) this.state.preWindowPromptSessionKeys.add(key);
    }
  }

  /** Internal shared email -> account_id lookup to avoid duplicating the map in AnnualReportAccumulator. */
  public getMappedAccountIdsForEmail(emailLower: string): ReadonlySet<string> | undefined {
    return this.state.emailToAccountIds.get(emailLower);
  }

  /** Internal pre-filtered fast path for AnnualReportAccumulator. */
  public addPreFilteredWindowEvent(
    ev: InsightEventSample,
    dt: LocalDateTimeParts & { minute: number },
  ): IngestedWindowEventMeta {
    return addPreFilteredWindowEventToState(this.state, ev, dt);
  }

  public addEvent(ev: InsightEventSample): void {
    addEventToState(this.state, ev);
  }

  public finalize(): InsightsReport {
    const state = this.state;
    state.reportModelLabelResolver = createReportPublicModelLabelResolver(state.modelTotals.keys());
    const sortedDays = [...state.dailyMap.keys()].sort();
    const actualStartDate = Number.isFinite(state.minTs) ? formatLocalDate(new Date(state.minTs * 1000)) : null;
    const actualEndDate = state.maxTs > 0 ? formatLocalDate(new Date(state.maxTs * 1000)) : null;
    const coveredDays = actualStartDate && actualEndDate
      ? Math.max(1, Math.floor((Date.parse(actualEndDate) - Date.parse(actualStartDate)) / 86_400_000) + 1)
      : 0;

    const sessionAnalytics = analyzeOrderedSessions(state);

    const quotaCard = buildQuotaValueCard(state);
    const computeCard = buildComputeValueCard(state);
    const modelCard = buildModelMixCard(state, sessionAnalytics);
    const cacheCard = buildCacheHitCard(state, sessionAnalytics);
    const rhythmCard = buildCodingRhythmCard(state, sortedDays);
    const velocityCard = buildTokenVelocityCard(state);
    const sessionCard = buildSessionDepthCard(state, sessionAnalytics);
    const profileCard = buildDevProfileCard(state, {
      compute: computeCard.data,
      models: modelCard.data,
      cache: cacheCard.data,
      rhythm: rhythmCard.data,
      velocity: velocityCard.data,
      sessions: sessionCard.data,
      coveredDays,
    });

    const pricedTokenPct = state.totalTokens > 0 ? round1((state.pricedTokens / state.totalTokens) * 100) : 0;
    const availableYears = [...state.availableYears].sort((a, b) => b - a);
    const cardGroups: InsightCardGroup[] = [
      {
        id: 'spotlight',
        title: translateInsight(state, 'insights.group.spotlight'),
        cards: [
          { id: 'dev_profile', weight: 'hero' },
          { id: 'model_mix', weight: 'wide' },
        ],
      },
      {
        id: 'efficiency_value',
        title: translateInsight(state, 'insights.group.efficiency_value'),
        cards: [
          { id: 'compute_value', weight: 'standard' },
          { id: 'cache_hit', weight: 'standard' },
        ],
      },
      {
        id: 'rhythm_experience',
        title: translateInsight(state, 'insights.group.rhythm_experience'),
        cards: [
          { id: 'coding_rhythm', weight: 'standard' },
          { id: 'session_depth', weight: 'standard' },
          { id: 'token_velocity', weight: 'standard' },
          { id: 'quota_value', weight: 'standard' },
        ],
      },
    ];

    return {
      schema_version: 2,
      meta: {
        range: state.range,
        start_date: state.startDate,
        end_date: state.endDate,
        actual_start_date: actualStartDate,
        actual_end_date: actualEndDate,
        covered_days: coveredDays,
        active_days: sortedDays.length,
        total_requests: state.totalRequests,
        total_tokens: state.totalTokens,
        total_output_tokens: state.totalOutputTokens,
        total_usd: computeCard.data.total_usd,
        total_cache_saved_usd: computeCard.data.total_cache_saved_usd,
        priced_token_pct: pricedTokenPct,
        unpriced_tokens: state.unpricedTokens,
        has_enterprise_vertex: state.enterpriseVertexTokens > 0,
        has_consumer_account: state.consumerTokens > 0,
        timezone_offset_min: new Date(state.nowMs).getTimezoneOffset(),
        available_years: availableYears,
        generated_at: state.nowSec,
        locale: state.locale,
      },
      filters: {
        selected_account_id: sanitizePublicFilterAccountId(state.filterAccountId),
        selected_environment_id: sanitizePublicFilterEnvironmentId(state.filterEnvId),
        has_ssh_data: state.hasAnySshData,
      },
      environment_breakdown: buildEnvironmentBreakdown(state),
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
      card_groups: cardGroups,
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
