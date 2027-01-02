import { getActiveLocale, translate } from '../i18n.js';
import type { ThinkingEffortLevel } from '../model-identity.js';
import type { QuotaCycleSnapshotRow, QuotaCycleWindowKind } from '../quota-cycle-snapshots.js';
import { resolveCanonicalSessionGroupKey } from '../usage-aggregate.js';
import { WeightedSpeedTracker } from '../usage-speed.js';
import {
  createQuarterDateTimeResolver,
  normalizeInsightBaseModel,
  pad2,
  resolveInsightsWindowBounds,
  resolveInsightThinkingEffort,
  round1,
  type LocalDateTimeParts,
} from './helpers-format.js';
import { LogTtftHistogram } from './helpers-pricing.js';
import { sanitizePublicModelDisplayName } from './helpers-sanitize.js';
import type {
  InsightEventSample,
  InsightsEnvironmentTotal,
  InsightsLocale,
  InsightsPreloadedMeta,
  InsightsQueryOptions,
  InsightsRangePreset,
  ModelHandoffPair,
  PromptSizeBucket,
  SessionDepthTopSession,
  SessionDepthTopTask,
} from './types.js';

export interface ActiveCycleMatcher {
  snapshot: QuotaCycleSnapshotRow;
  accountId: string;
  accountEmailLower: string;
  accountScopeKey: string;
  poolUsd: number;
  poolCacheReadSavedUsd: number;
  poolCacheWritePremiumUsd: number;
  poolTokens: number;
  poolPricedTokens: number;
  poolInputTokens: number;
  poolCacheReadTokens: number;
  poolCacheWriteTokens: number;
  hasUnpriced: boolean;
  hasPriced: boolean;
}

export interface InternalComputeBucket {
  key: string;
  label: string;
  usd: number;
  cacheReadSavedUsd: number;
  cacheWritePremiumUsd: number;
  tokens: number;
  pricedTokens: number;
  requests: number;
  pricedRequests: number;
}

export interface InternalModelTotals {
  tokens: number;
  pricedTokens: number;
  pricedRequests: number;
  outputTokens: number;
  requests: number;
  promptRequests: number;
  usd: number;
  cached: number;
  cacheWrite: number;
  uncachedInput: number;
  prompt: number;
  sshTokens: number;
  nightRequests: number;
  effortDeep: number;
  effortMedium: number;
  effortLight: number;
  effortUntagged: number;
  speedTracker: WeightedSpeedTracker;
  ttftHist: LogTtftHistogram;
}

export interface InternalSessionEvent {
  ts: number;
  gen: number;
  hasGen: boolean;
  sourceId: string;
  model: string;
  effort: ThinkingEffortLevel | null;
  promptTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

export interface InternalTurnTask {
  turnIndex: number;
  activeSec: number;
  fallbackModelSec: number;
  llmSteps: number;
  toolCalls: number;
  tokens: number;
  usd: number;
  lastTs: number;
  modelTokens: Map<string, number>;
}

export interface InternalSession {
  key: string;
  accountId: string;
  emailLower: string;
  envScope: string;
  baseKey: string;
  turns: number;
  tokens: number;
  usd: number;
  promptTokens: number;
  cachedTokens: number;
  firstTs: number;
  lastTs: number;
  envKind: 'local' | 'ssh';
  isWeekend: boolean;
  modelTokens: Map<string, number>;
  turnTasks?: Map<number, InternalTurnTask>;
  events: InternalSessionEvent[];
  eventsTruncated: boolean;
}

export interface InternalDailyRow {
  date: string;
  requests: number;
  tokens: number;
  modelTokens: Map<string, number>;
}

export interface InternalMonthlyEvo {
  month: string;
  tokens: number;
  requests: number;
  cached: number;
  prompt: number;
  deepEffortRequests: number;
  modelTokens: Map<string, number>;
}

export interface IndexedMatcherBucket {
  matchers: ActiveCycleMatcher[];
  prefixMaxPeak: number[];
}

export interface DeferredQuotaEvent {
  timestamp: number;
  timestamp_kind?: 'start' | 'end';
  model: string;
  account_id: string;
  account_email_lower: string;
  streaming_duration_seconds: number | null;
  total_tokens: number;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  priced: boolean;
  usd: number;
  readSaved: number;
  writePremium: number;
}

export interface ModelSessionStatEntry {
  sessions: number;
  turnsSum: number;
  tokensSum: number;
  deepSessions: number;
  turnsHist: Map<number, number>;
}

export interface OrderedSessionAnalytics {
  trackedSessions: number;
  truncatedLongSessions: number;
  multiModelSessions: number;
  multiModelSessionPct: number;
  effortEscalations: number;
  handoffPairs: ModelHandoffPair[];
  warmHitRatePct: number | null;
  coldStartRequestPct: number;
  ttlExpiryEvents: number;
  modelSessionStats: Map<string, ModelSessionStatEntry>;
}

export interface InsightsAccumulatorState {
  readonly range: InsightsRangePreset;
  readonly nowMs: number;
  readonly nowSec: number;
  readonly asOfExclusiveSec: number;
  readonly locale: InsightsLocale;
  readonly startSec: number | null;
  readonly endExclusiveSec: number;
  readonly effectiveEndExclusiveSec: number;
  readonly startDate: string | null;
  readonly endDate: string;
  readonly filterAccountId: string;
  readonly filterAccountEmailLower: string;
  readonly preferredQuotaAccountId: string;
  readonly preferredQuotaAccountEmailLower: string;
  readonly filterEnvId: string;
  readonly granularity: 'day' | 'week' | 'month';
  readonly trendGranularity: 'week' | 'month';
  readonly resolveDateTime: (sec: number) => LocalDateTimeParts & { minute: number };
  readonly baseModelCache: Map<string, string>;
  readonly thinkingEffortCache: Map<string, ThinkingEffortLevel | null>;
  readonly sessionGroupKeyCache: Map<string, string>;
  lastSessionHasEntry: boolean;
  lastSessionEnvKind: string;
  lastSessionEnvId: string;
  lastSessionTrajId: string;
  lastSessionSourceId: string;
  lastSessionDbFile: string;
  lastSessionGroupKey: string;
  reportModelLabelResolver: (baseModel: string) => string;

  readonly availableYears: Set<number>;
  hasAnySshData: boolean;
  readonly allFilteredDates: Set<string>;

  totalRequests: number;
  promptRequests: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalCacheWriteTokens: number;
  totalUsd: number;
  totalCacheReadSavedUsd: number;
  totalCacheReadPremiumUsd: number;
  totalCacheWriteSavedUsd: number;
  totalCacheWritePremiumUsd: number;
  totalInputUsd: number;
  totalOutputUsd: number;
  totalCacheReadUsd: number;
  totalCacheWriteUsd: number;
  hasAnyCostBreakdown: boolean;

  pricedRequests: number;
  unpricedRequests: number;
  pricedTokens: number;
  unpricedTokens: number;
  readonly unpricedModels: Set<string>;

  consumerTokens: number;
  enterpriseVertexTokens: number;
  consumerUsd: number;
  enterpriseVertexUsd: number;

  highCacheHitRequests: number;
  minTs: number;
  maxTs: number;

  readonly promptSizeCounts: Record<PromptSizeBucket['id'], { requests: number; tokens: number; cachedTokens: number }>;

  readonly computeBuckets: Map<string, InternalComputeBucket>;
  readonly dailyMap: Map<string, InternalDailyRow>;
  readonly monthlyEvolutionMap: Map<string, InternalMonthlyEvo>;
  readonly modelTotals: Map<string, InternalModelTotals>;
  readonly modelTrendBuckets: Map<string, { label: string; total: number; requests: number; byModel: Map<string, number> }>;
  readonly effortMap: Map<string, { requests: number; tokens: number }>;
  taggedEffortRequests: number;
  deepEffortRequests: number;
  mediumEffortRequests: number;
  lightEffortRequests: number;
  readonly cacheBuckets: Map<string, { label: string; cached: number; cacheWrite: number; uncachedInput: number; prompt: number; requests: number; promptRequests: number }>;
  readonly velocityBuckets: Map<string, { label: string; speedTracker: WeightedSpeedTracker; ttftHist: LogTtftHistogram }>;

  readonly hourlyRequests: number[];
  readonly hourlyTokens: number[];
  readonly weekdayHourlyRequests: number[];
  readonly weekendHourlyRequests: number[];
  readonly heatmapRequests: number[][];
  readonly heatmapTokens: number[][];

  readonly weekdayDates: Set<string>;
  readonly weekendDates: Set<string>;
  weekdayRequests: number;
  weekendRequests: number;
  weekdayDeepEffortRequests: number;
  weekendDeepEffortRequests: number;
  readonly weekdayModelTokens: Map<string, number>;
  readonly weekendModelTokens: Map<string, number>;

  readonly dayHourMask: Map<string, number>;
  readonly dayLateDirectCandidates: Map<string, { offsetMin: number; time: string; date: string; model: string }>;
  readonly dayHour4Candidates: Map<string, {
    latest: { offsetMin: number; minOfDay: number; time: string; date: string; model: string };
    earliest: { offsetMin: number; minOfDay: number; time: string; date: string; model: string };
  }>;
  readonly dayEarlyMorningCandidates: Map<string, { minOfDay: number; time: string; date: string; model: string }>;

  readonly globalSpeedTracker: WeightedSpeedTracker;
  readonly globalTtftHist: LogTtftHistogram;
  pairedWaitSampleCount: number;
  pairedTtftSeconds: number;
  pairedStreamingSeconds: number;
  readonly effortSpeed: {
    standard: { requests: number; outputTokens: number; speedTracker: WeightedSpeedTracker; ttftHist: LogTtftHistogram };
    deep: { requests: number; outputTokens: number; speedTracker: WeightedSpeedTracker; ttftHist: LogTtftHistogram };
  };
  readonly timeSlots: Array<{
    slotIndex: number;
    label: string;
    speedTracker: WeightedSpeedTracker;
    ttftHist: LogTtftHistogram;
    modelCounts: Map<string, number>;
  }>;

  readonly sessions: Map<string, InternalSession>;
  readonly preWindowPromptSessionKeys: Set<string>;
  readonly skipSessionEvents: boolean;
  totalStoredSessionEvents: number;
  readonly streamOrderedBySessionGroup: boolean;
  currentSessionGroupKey: string | null;
  evictedSessionBoundaryKey: string | null;
  trackedSessionsCount: number;
  trackedRequestsCount: number;
  trackedTokensCount: number;
  wdSessionCount: number;
  wdSessionTurnsSum: number;
  weSessionCount: number;
  weSessionTurnsSum: number;
  multiModelSessionsCount: number;
  truncatedLongSessionsCount: number;
  effortEscalationsCount: number;
  totalHandoffsCount: number;
  readonly handoffCounts: Map<string, { from: string; to: string; count: number }>;
  warmPromptSum: number;
  warmCachedSum: number;
  coldStartRequestsCount: number;
  orderedPromptRequestsCount: number;
  ttlExpiryEventsCount: number;
  readonly sessionBucketAgg: {
    short: { sessions: number; tokens: number; prompt: number; cached: number };
    medium: { sessions: number; tokens: number; prompt: number; cached: number };
    long: { sessions: number; tokens: number; prompt: number; cached: number };
    deep: { sessions: number; tokens: number; prompt: number; cached: number };
  };
  readonly allTurnsHist: Map<number, number>;
  readonly localTurnsHist: Map<number, number>;
  readonly sshTurnsHist: Map<number, number>;
  localSessionsCount: number;
  localSessionsTurnsSum: number;
  sshSessionsCount: number;
  sshSessionsTurnsSum: number;
  readonly modelSessionStats: Map<string, ModelSessionStatEntry>;
  readonly topSessionCandidates: Array<SessionDepthTopSession & { _sortKey: string }>;
  readonly topTaskCandidates: Array<SessionDepthTopTask & { _sortKey: string }>;
  trackedTasksCount: number;
  readonly emailToAccountIds: Map<string, Set<string>>;
  untrackedSessionRequests: number;
  localTokens: number;
  sshTokens: number;
  localRequests: number;
  sshRequests: number;
  readonly sshHostIds: Set<string>;
  readonly sshModelTokens: Map<string, number>;
  readonly hasPreloadedEnvTotals: boolean;
  readonly includeEnvironmentTotals: boolean;
  readonly envWindowTotals: Map<string, InsightsEnvironmentTotal>;

  readonly quotaEmailToIds: Map<string, Set<string>>;
  readonly quotaIdToEmails: Map<string, Set<string>>;
  readonly quotaIdentityConflictEmails: Set<string>;
  readonly quotaIdentityConflictIds: Set<string>;
  cycleMatchers: ActiveCycleMatcher[];
  readonly matchersByEmail: Map<string, IndexedMatcherBucket>;
  readonly matchersByAccountId: Map<string, IndexedMatcherBucket>;
  hasIncompleteIdentitySnapshots: boolean;
  readonly incompleteMatchers: ActiveCycleMatcher[];
  readonly deferredQuotaEvents: DeferredQuotaEvent[];
  minCycleStartSec: number;
  maxCyclePeakSec: number;
  totalSnapshotCount: number;
  filteredLowSampleCount: number;
  hasPreloadedQuotaCounts: boolean;
}

export function createInsightsAccumulatorState(
  options: InsightsQueryOptions = {},
  preloadedMeta?: InsightsPreloadedMeta,
): InsightsAccumulatorState {
  const range: InsightsRangePreset = options.range ?? '90d';
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
    ? options.nowMs
    : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const asOfExclusiveSec = nowSec + 1;
  const locale = options.locale ?? getActiveLocale();
  const bounds = resolveInsightsWindowBounds(range, nowMs);
  const startSec = bounds.startSec;
  const endExclusiveSec = bounds.endExclusiveSec;
  const effectiveEndExclusiveSec = Math.min(endExclusiveSec, asOfExclusiveSec);
  const startDate = bounds.startDate;
  const endDate = bounds.endDate;
  const filterAccountId = (options.accountId ?? 'all').trim() || 'all';
  const filterAccountEmailLower = (options.accountEmail ?? '').trim().toLowerCase();
  const preferredQuotaAccountId = (options.preferredQuotaAccountId ?? '').trim();
  const preferredQuotaAccountEmailLower = (options.preferredQuotaAccountEmail ?? '').trim().toLowerCase();
  const filterEnvId = (options.environmentId ?? 'all').trim() || 'all';
  const includeEnvironmentTotals = options.includeEnvironmentTotals === true;
  const granularity: 'day' | 'week' | 'month' = range === '30d' ? 'day' : range === '90d' ? 'week' : 'month';
  const trendGranularity: 'week' | 'month' = range === '30d' || range === '90d' ? 'week' : 'month';

  const availableYears = new Set<number>();
  let hasAnySshData = false;
  const allFilteredDates = new Set<string>();
  const envWindowTotals = new Map<string, InsightsEnvironmentTotal>();
  let hasPreloadedEnvTotals = preloadedMeta?.skipEnvironmentWindowTotals === true;

  if (preloadedMeta?.availableYears) {
    for (const y of preloadedMeta.availableYears) {
      if (Number.isInteger(y) && y >= 2020 && y <= 2100) availableYears.add(y);
    }
  }
  if (preloadedMeta?.hasAnySshData) {
    hasAnySshData = true;
  }
  if (preloadedMeta?.environmentTotals) {
    hasPreloadedEnvTotals = true;
    for (const row of preloadedMeta.environmentTotals) {
      const kind: 'local' | 'ssh' = row.kind === 'ssh' ? 'ssh' : 'local';
      const rawId = typeof row.id === 'string' ? row.id.trim() : '';
      const id = kind === 'local' ? 'local' : rawId;
      if (!id) continue;
      const tokens = Math.max(0, Number(row.total_tokens) || 0);
      const reqs = Math.max(0, Number(row.request_count) || 0);
      const existing = envWindowTotals.get(id);
      if (existing) {
        existing.total_tokens += tokens;
        existing.request_count += reqs;
      } else {
        envWindowTotals.set(id, { id, kind, total_tokens: tokens, request_count: reqs });
      }
      if (kind === 'ssh') hasAnySshData = true;
    }
  }
  if (preloadedMeta?.priorActiveDates) {
    for (const d of preloadedMeta.priorActiveDates) {
      if (d) allFilteredDates.add(d);
    }
  }

  let preWindowPromptSessionKeys: Set<string>;
  if (
    preloadedMeta?.takePreWindowSessionKeysOwnership &&
    preloadedMeta.preWindowPromptSessionKeys instanceof Set
  ) {
    preWindowPromptSessionKeys = preloadedMeta.preWindowPromptSessionKeys;
  } else {
    preWindowPromptSessionKeys = new Set<string>();
    if (preloadedMeta?.preWindowPromptSessionKeys) {
      for (const sk of preloadedMeta.preWindowPromptSessionKeys) {
        if (sk) preWindowPromptSessionKeys.add(sk);
      }
    }
  }

  const emailToAccountIds = new Map<string, Set<string>>();
  if (preloadedMeta?.accountIdentityPairs) {
    for (const [aid, aem] of preloadedMeta.accountIdentityPairs) {
      const cleanId = typeof aid === 'string' ? aid.trim() : '';
      const cleanEm = typeof aem === 'string' ? aem.trim().toLowerCase() : '';
      if (cleanId && cleanEm) {
        let set = emailToAccountIds.get(cleanEm);
        if (!set) {
          set = new Set();
          emailToAccountIds.set(cleanEm, set);
        }
        set.add(cleanId);
      }
    }
  }

  return {
    range,
    nowMs,
    nowSec,
    asOfExclusiveSec,
    locale,
    startSec,
    endExclusiveSec,
    effectiveEndExclusiveSec,
    startDate,
    endDate,
    filterAccountId,
    filterAccountEmailLower,
    preferredQuotaAccountId,
    preferredQuotaAccountEmailLower,
    filterEnvId,
    granularity,
    trendGranularity,
    resolveDateTime: createQuarterDateTimeResolver(),
    baseModelCache: new Map(),
    thinkingEffortCache: new Map(),
    sessionGroupKeyCache: new Map(),
    lastSessionHasEntry: false,
    lastSessionEnvKind: '',
    lastSessionEnvId: '',
    lastSessionTrajId: '',
    lastSessionSourceId: '',
    lastSessionDbFile: '',
    lastSessionGroupKey: '',
    reportModelLabelResolver: sanitizePublicModelDisplayName,

    availableYears,
    hasAnySshData,
    allFilteredDates,

    totalRequests: 0,
    promptRequests: 0,
    totalTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0,
    totalCacheWriteTokens: 0,
    totalUsd: 0,
    totalCacheReadSavedUsd: 0,
    totalCacheReadPremiumUsd: 0,
    totalCacheWriteSavedUsd: 0,
    totalCacheWritePremiumUsd: 0,
    totalInputUsd: 0,
    totalOutputUsd: 0,
    totalCacheReadUsd: 0,
    totalCacheWriteUsd: 0,
    hasAnyCostBreakdown: false,

    pricedRequests: 0,
    unpricedRequests: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    unpricedModels: new Set(),

    consumerTokens: 0,
    enterpriseVertexTokens: 0,
    consumerUsd: 0,
    enterpriseVertexUsd: 0,

    highCacheHitRequests: 0,
    minTs: Infinity,
    maxTs: 0,

    promptSizeCounts: { le_32k: { requests: 0, tokens: 0, cachedTokens: 0 }, '32k_100k': { requests: 0, tokens: 0, cachedTokens: 0 }, '100k_200k': { requests: 0, tokens: 0, cachedTokens: 0 }, gt_200k: { requests: 0, tokens: 0, cachedTokens: 0 } },

    computeBuckets: new Map(),
    dailyMap: new Map(),
    monthlyEvolutionMap: new Map(),
    modelTotals: new Map(),
    modelTrendBuckets: new Map(),
    effortMap: new Map(),
    taggedEffortRequests: 0,
    deepEffortRequests: 0,
    mediumEffortRequests: 0,
    lightEffortRequests: 0,
    cacheBuckets: new Map(),
    velocityBuckets: new Map(),

    hourlyRequests: new Array<number>(24).fill(0),
    hourlyTokens: new Array<number>(24).fill(0),
    weekdayHourlyRequests: new Array<number>(24).fill(0),
    weekendHourlyRequests: new Array<number>(24).fill(0),
    heatmapRequests: Array.from({ length: 7 }, () => new Array<number>(24).fill(0)),
    heatmapTokens: Array.from({ length: 7 }, () => new Array<number>(24).fill(0)),

    weekdayDates: new Set(),
    weekendDates: new Set(),
    weekdayRequests: 0,
    weekendRequests: 0,
    weekdayDeepEffortRequests: 0,
    weekendDeepEffortRequests: 0,
    weekdayModelTokens: new Map(),
    weekendModelTokens: new Map(),

    dayHourMask: new Map(),
    dayLateDirectCandidates: new Map(),
    dayHour4Candidates: new Map(),
    dayEarlyMorningCandidates: new Map(),

    globalSpeedTracker: new WeightedSpeedTracker(),
    globalTtftHist: new LogTtftHistogram(),
    pairedWaitSampleCount: 0,
    pairedTtftSeconds: 0,
    pairedStreamingSeconds: 0,
    effortSpeed: {
      standard: { requests: 0, outputTokens: 0, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() },
      deep: { requests: 0, outputTokens: 0, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() },
    },
    timeSlots: Array.from({ length: 8 }, (_, idx) => ({
      slotIndex: idx,
      label: `${pad2(idx * 3)}–${pad2((idx + 1) * 3)}`,
      speedTracker: new WeightedSpeedTracker(),
      ttftHist: new LogTtftHistogram(),
      modelCounts: new Map<string, number>(),
    })),

    sessions: new Map(),
    preWindowPromptSessionKeys,
    skipSessionEvents: preloadedMeta?.skipSessionEvents === true,
    totalStoredSessionEvents: 0,
    streamOrderedBySessionGroup: preloadedMeta?.streamOrderedBySessionGroup === true,
    currentSessionGroupKey: null,
    evictedSessionBoundaryKey: null,
    trackedSessionsCount: 0,
    trackedRequestsCount: 0,
    trackedTokensCount: 0,
    wdSessionCount: 0,
    wdSessionTurnsSum: 0,
    weSessionCount: 0,
    weSessionTurnsSum: 0,
    multiModelSessionsCount: 0,
    truncatedLongSessionsCount: 0,
    effortEscalationsCount: 0,
    totalHandoffsCount: 0,
    handoffCounts: new Map(),
    warmPromptSum: 0,
    warmCachedSum: 0,
    coldStartRequestsCount: 0,
    orderedPromptRequestsCount: 0,
    ttlExpiryEventsCount: 0,
    sessionBucketAgg: { short: { sessions: 0, tokens: 0, prompt: 0, cached: 0 }, medium: { sessions: 0, tokens: 0, prompt: 0, cached: 0 }, long: { sessions: 0, tokens: 0, prompt: 0, cached: 0 }, deep: { sessions: 0, tokens: 0, prompt: 0, cached: 0 } },
    allTurnsHist: new Map(),
    localTurnsHist: new Map(),
    sshTurnsHist: new Map(),
    localSessionsCount: 0,
    localSessionsTurnsSum: 0,
    sshSessionsCount: 0,
    sshSessionsTurnsSum: 0,
    modelSessionStats: new Map(),
    topSessionCandidates: [],
    topTaskCandidates: [],
    trackedTasksCount: 0,
    emailToAccountIds,
    untrackedSessionRequests: 0,
    localTokens: 0,
    sshTokens: 0,
    localRequests: 0,
    sshRequests: 0,
    sshHostIds: new Set(),
    sshModelTokens: new Map(),
    hasPreloadedEnvTotals,
    includeEnvironmentTotals,
    envWindowTotals,

    quotaEmailToIds: new Map(),
    quotaIdToEmails: new Map(),
    quotaIdentityConflictEmails: new Set(),
    quotaIdentityConflictIds: new Set(),
    cycleMatchers: [],
    matchersByEmail: new Map(),
    matchersByAccountId: new Map(),
    hasIncompleteIdentitySnapshots: false,
    incompleteMatchers: [],
    deferredQuotaEvents: [],
    minCycleStartSec: Infinity,
    maxCyclePeakSec: 0,
    totalSnapshotCount: 0,
    filteredLowSampleCount: 0,
    hasPreloadedQuotaCounts: false,
  };
}

export function resolveCachedSessionGroupKey(state: InsightsAccumulatorState, ev: InsightEventSample): string {
  if (ev.session_group_key !== undefined) {
    return ev.session_group_key;
  }
  const envKind = ev.env_kind;
  const envId = ev.env_id;
  const trajId = ev.trajectory_id ?? '';
  const sourceId = ev.source_id;
  const dbFile = ev.db_file;
  if (
    state.lastSessionHasEntry &&
    state.lastSessionEnvKind === envKind &&
    state.lastSessionEnvId === envId &&
    state.lastSessionTrajId === trajId &&
    state.lastSessionSourceId === sourceId &&
    state.lastSessionDbFile === dbFile
  ) {
    return state.lastSessionGroupKey;
  }
  const rawCacheKey = `${envKind}\0${envId}\0${trajId}\0${sourceId}\0${dbFile}`;
  const cached = state.sessionGroupKeyCache.get(rawCacheKey);
  if (cached !== undefined) {
    state.lastSessionHasEntry = true;
    state.lastSessionEnvKind = envKind;
    state.lastSessionEnvId = envId;
    state.lastSessionTrajId = trajId;
    state.lastSessionSourceId = sourceId;
    state.lastSessionDbFile = dbFile;
    state.lastSessionGroupKey = cached;
    return cached;
  }
  const resolved = resolveCanonicalSessionGroupKey(ev);
  if (state.sessionGroupKeyCache.size >= 4096) {
    const oldestKey = state.sessionGroupKeyCache.keys().next().value;
    if (oldestKey !== undefined) state.sessionGroupKeyCache.delete(oldestKey);
  }
  state.sessionGroupKeyCache.set(rawCacheKey, resolved);
  state.lastSessionHasEntry = true;
  state.lastSessionEnvKind = envKind;
  state.lastSessionEnvId = envId;
  state.lastSessionTrajId = trajId;
  state.lastSessionSourceId = sourceId;
  state.lastSessionDbFile = dbFile;
  state.lastSessionGroupKey = resolved;
  return resolved;
}

export function resolveCachedBaseModel(state: InsightsAccumulatorState, rawModel: string): string {
  const cached = state.baseModelCache.get(rawModel);
  if (cached !== undefined) return cached;
  const normalized = normalizeInsightBaseModel(rawModel);
  if (state.baseModelCache.size < 512) {
    state.baseModelCache.set(rawModel, normalized);
  }
  return normalized;
}

export function resolveCachedThinkingEffort(state: InsightsAccumulatorState, rawEffort: string | undefined, rawModel: string): ThinkingEffortLevel | null {
  const key = rawEffort ? `${rawEffort}\0${rawModel}` : rawModel;
  const cached = state.thinkingEffortCache.get(key);
  if (cached !== undefined) return cached;
  const resolved = resolveInsightThinkingEffort(rawEffort, rawModel);
  if (state.thinkingEffortCache.size < 512) {
    state.thinkingEffortCache.set(key, resolved);
  }
  return resolved;
}

export function translateInsight(state: InsightsAccumulatorState, key: string, params?: Record<string, string | number>, fallback = ''): string {
  return translate(state.locale, key, params, { namespace: 'backend', fallback: fallback || key });
}
export function translateAppInsight(state: InsightsAccumulatorState, key: string, params?: Record<string, string | number>, fallback = ''): string {
  return translate(state.locale, key, params, { namespace: 'app', fallback: fallback || key });
}
export function formatWindowKind(state: InsightsAccumulatorState, windowKind: QuotaCycleWindowKind): string {
  return translateInsight(state, `insights.quota_value.window.${windowKind}`, undefined, windowKind);
}
export function formatWaitDuration(state: InsightsAccumulatorState, seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  if (sec >= 3600) {
    const hrs = round1(sec / 3600);
    return translateInsight(state, 'insights.common.duration_h', { value: hrs }, `${hrs}h`);
  }
  if (sec >= 60) {
    const mins = Math.max(1, Math.round(sec / 60));
    return translateInsight(state, 'insights.common.duration_m', { value: mins }, `${mins}m`);
  }
  return translateInsight(state, 'insights.common.duration_s', { value: sec }, `${sec}s`);
}
