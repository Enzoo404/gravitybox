import { bt } from '../i18n.js';
import { getUsageModelDisplayName } from '../model-catalog.js';
import type { ApiPricing, ApiPricingEntry } from '../pricing.js';
import { computeEventOutputTps, resolveLocalPeriodBounds, roundOutputTps } from '../usage-speed.js';
import {
  normalizeEventEnvironment,
  type CustomDateRange,
  type GenerationEvent,
  type LedgerEvent,
} from '../usage-types.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import { createModelQueryMatcher } from './model-query-matcher.js';
import { collectConflictingEmailsFromEvents, matchesUsageAccountFilter } from './aggregate-identity.js';
import {
  derivePublicConversationId,
  derivePublicConversationIdForRootUuid,
  extractLocalConversationUuid,
  normalizeConversationSortBy,
  resolveConversationSourceKind,
  type UsageConversationSortBy,
  type UsageConversationSourceKind,
} from './conversation-id.js';
import {
  EMPTY_CONVERSATION_METADATA_INDEX,
  loadConversationMetadataIndex,
  type ConversationMetadataIndex,
} from './conversation-metadata.js';

export interface UsageConversationRow {
  conversation_id: string;
  short_code: string;
  title?: string;
  workspace_name?: string;
  source_kind: UsageConversationSourceKind;
  subagent_count: number;
  first_timestamp_seconds: number;
  last_timestamp_seconds: number;
  request_count: number;
  turn_count: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  estimated_usd: number | null;
  priced: boolean;
  has_unpriced: boolean;
  primary_model: string;
  primary_display_name?: string;
  model_count: number;
  environment_kind: 'local' | 'ssh';
  environment_id: string;
  environment_label: string;
  account_email: string | null;
  account_confidence: string;
  output_tps?: number | null;
}

export interface UsageConversationsPage {
  rows: UsageConversationRow[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
  sort_by: UsageConversationSortBy;
}

export interface ConversationAccumulator {
  conversationId: string;
  rootUuid: string | null;
  sourceKind: UsageConversationSourceKind;
  subagentUuids: Set<string>;
  firstTs: number;
  lastTs: number;
  requestCount: number;
  parentTurnIndices: Set<number>;
  fallbackTurnKeys: Set<string>;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  usdSum: number;
  pricedCount: number;
  unpricedCount: number;
  modelStats: Map<string, { tokens: number; count: number }>;
  modelEfforts: Map<string, Set<string>>;
  tpsOutputSum: number;
  tpsDurationSum: number;
  envKind: 'local' | 'ssh';
  envId: string;
  envLabel: string;
  accountEmail: string | null;
  accountConfidence: string;
}

export function accumulateConversationEvent(
  buckets: Map<string, ConversationAccumulator>,
  event: LedgerEvent | GenerationEvent,
  resolvedModel: string,
  cost: number | null,
  metadataIndex: ConversationMetadataIndex = EMPTY_CONVERSATION_METADATA_INDEX,
  precomputedEffort?: string | null,
): void {
  const parentMap = metadataIndex.parentMap;
  const localUuid = extractLocalConversationUuid(event as LedgerEvent);
  const rootUuid = localUuid ? metadataIndex.resolveRootUuid(localUuid) : null;
  const isSubagent = Boolean(localUuid && rootUuid && rootUuid !== localUuid);
  const convId = rootUuid
    ? derivePublicConversationIdForRootUuid(rootUuid)
    : derivePublicConversationId(event as LedgerEvent, parentMap);
  const sourceKind = resolveConversationSourceKind(event as LedgerEvent);
  const env = normalizeEventEnvironment(event);
  const ts =
    typeof event.timestamp_seconds === 'number' && Number.isFinite(event.timestamp_seconds)
      ? event.timestamp_seconds
      : 0;
  const input = Math.max(0, Number(event.input_tokens) || 0);
  const output = Math.max(0, Number(event.output_tokens) || 0);
  const cached = Math.max(0, Number(event.cached_tokens) || 0);
  const cacheWrite = Math.max(0, Number(event.cache_write_tokens) || 0);
  const total = Math.max(0, Number(event.total_tokens) || 0);
  let acc = buckets.get(convId);
  if (!acc) {
    acc = {
      conversationId: convId,
      rootUuid,
      sourceKind,
      subagentUuids: new Set<string>(),
      firstTs: ts,
      lastTs: ts,
      requestCount: 0,
      parentTurnIndices: new Set<number>(),
      fallbackTurnKeys: new Set<string>(),
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      usdSum: 0,
      pricedCount: 0,
      unpricedCount: 0,
      modelStats: new Map(),
      modelEfforts: new Map(),
      tpsOutputSum: 0,
      tpsDurationSum: 0,
      envKind: env.kind,
      envId: env.id,
      envLabel: env.label,
      accountEmail: event.account_email ?? null,
      accountConfidence: event.account_confidence ?? 'unknown',
    };
    buckets.set(convId, acc);
  }
  if (!acc.rootUuid && rootUuid) {
    acc.rootUuid = rootUuid;
  }
  if (isSubagent && localUuid) {
    acc.subagentUuids.add(localUuid);
  }
  acc.requestCount += 1;
  if (ts > 0 && (acc.firstTs <= 0 || ts < acc.firstTs)) acc.firstTs = ts;
  if (ts > acc.lastTs) {
    acc.lastTs = ts;
    if (event.account_email) {
      acc.accountEmail = event.account_email;
      acc.accountConfidence = event.account_confidence ?? acc.accountConfidence;
    }
    if (env.label) acc.envLabel = env.label;
  } else if (!acc.accountEmail && event.account_email) {
    acc.accountEmail = event.account_email;
    acc.accountConfidence = event.account_confidence ?? acc.accountConfidence;
  }
  if (typeof event.turn_index === 'number' && Number.isSafeInteger(event.turn_index) && event.turn_index >= 0) {
    if (!isSubagent) {
      acc.parentTurnIndices.add(event.turn_index);
    } else {
      acc.fallbackTurnKeys.add(`${localUuid ?? 'sub'}:${event.turn_index}`);
    }
  }
  acc.inputTokens += input;
  acc.outputTokens += output;
  acc.cachedTokens += cached;
  acc.cacheWriteTokens += cacheWrite;
  acc.totalTokens += total;
  if (cost !== null && Number.isFinite(cost)) {
    acc.usdSum += cost;
    acc.pricedCount += 1;
  } else {
    acc.unpricedCount += 1;
  }
  const prevModel = acc.modelStats.get(resolvedModel);
  if (prevModel) {
    prevModel.tokens += total;
    prevModel.count += 1;
  } else {
    acc.modelStats.set(resolvedModel, { tokens: total, count: 1 });
  }
  let effortSet = acc.modelEfforts.get(resolvedModel);
  if (!effortSet) {
    effortSet = new Set<string>();
    acc.modelEfforts.set(resolvedModel, effortSet);
  }
  const hydratedEffort =
    precomputedEffort !== undefined
      ? precomputedEffort
      : resolveHydratedModelInfo(event.model, event.thinking_effort).effort;
  const rawEffort = hydratedEffort || (typeof event.thinking_effort === 'string' ? event.thinking_effort.trim() : '');
  effortSet.add(rawEffort);
  const dur = event.streaming_duration_seconds;
  if (
    output > 0 &&
    typeof dur === 'number' &&
    Number.isFinite(dur) &&
    dur > 0 &&
    computeEventOutputTps(event) !== null
  ) {
    acc.tpsOutputSum += output;
    acc.tpsDurationSum += dur;
  }
}

export interface MaterializedConversationEntry {
  row: UsageConversationRow;
  modelEfforts: ReadonlyMap<string, ReadonlySet<string>>;
}

function matchesConversationSearchQuery(
  row: UsageConversationRow,
  modelEfforts: ReadonlyMap<string, ReadonlySet<string>>,
  rawQuery: string,
  modelMatcher: (candidate: string, candidateEffort?: string | null) => boolean,
): boolean {
  const qTrim = rawQuery.trim();
  if (!qTrim) return true;
  const qLower = qTrim.toLowerCase();
  const qCode = qLower.startsWith('#') ? qLower.slice(1) : qLower;
  if (qCode && (row.short_code.toLowerCase().includes(qCode) || row.conversation_id.toLowerCase().includes(qCode))) {
    return true;
  }
  if (row.title && row.title.toLowerCase().includes(qLower)) return true;
  if (row.workspace_name && row.workspace_name.toLowerCase().includes(qLower)) return true;
  if (row.environment_kind === 'ssh' && row.environment_label.toLowerCase().includes(qLower)) return true;
  if (row.source_kind === 'cli' && (qLower === 'cli' || qLower === 'agy')) return true;
  for (const [modelName, efforts] of modelEfforts.entries()) {
    if (efforts.size === 0) {
      if (modelMatcher(modelName, undefined)) return true;
    } else {
      for (const eff of efforts) {
        if (modelMatcher(modelName, eff || undefined)) return true;
      }
    }
  }
  return false;
}

export function materializeConversationEntries(
  buckets: Map<string, ConversationAccumulator>,
  metadataIndex: ConversationMetadataIndex = EMPTY_CONVERSATION_METADATA_INDEX,
): MaterializedConversationEntry[] {
  const entries: MaterializedConversationEntry[] = [];
  for (const acc of buckets.values()) {
    let primaryModel = '';
    let primaryTokens = -1;
    let primaryCount = -1;
    for (const [m, st] of acc.modelStats.entries()) {
      if (
        st.tokens > primaryTokens ||
        (st.tokens === primaryTokens && (st.count > primaryCount || (st.count === primaryCount && m < primaryModel)))
      ) {
        primaryModel = m;
        primaryTokens = st.tokens;
        primaryCount = st.count;
      }
    }
    const promptTokens = acc.inputTokens + acc.cachedTokens + acc.cacheWriteTokens;
    const cacheHitRate = promptTokens > 0 ? Math.round((acc.cachedTokens / promptTokens) * 1000) / 10 : null;
    const priced = acc.pricedCount > 0;
    const estimatedUsd = priced ? Math.round(acc.usdSum * 1e6) / 1e6 : null;
    const displayName = primaryModel ? getUsageModelDisplayName(primaryModel) : undefined;
    const outputTps =
      acc.tpsDurationSum > 0 && acc.tpsOutputSum > 0 ? roundOutputTps(acc.tpsOutputSum / acc.tpsDurationSum) : null;

    const rootMeta = acc.rootUuid ? metadataIndex.getMeta(acc.rootUuid) : undefined;
    let workspaceName = rootMeta?.workspaceName;
    if (!workspaceName && acc.subagentUuids.size > 0) {
      for (const subUuid of acc.subagentUuids) {
        const subMeta = metadataIndex.getMeta(subUuid);
        if (subMeta?.workspaceName) {
          workspaceName = subMeta.workspaceName;
          break;
        }
      }
    }
    const turnCount = acc.parentTurnIndices.size > 0 ? acc.parentTurnIndices.size : acc.fallbackTurnKeys.size;
    const row: UsageConversationRow = {
      conversation_id: acc.conversationId,
      short_code: acc.conversationId.slice(0, 6).toUpperCase(),
      ...(rootMeta?.title ? { title: rootMeta.title } : {}),
      ...(workspaceName ? { workspace_name: workspaceName } : {}),
      source_kind: acc.sourceKind,
      subagent_count: acc.subagentUuids.size,
      first_timestamp_seconds: acc.firstTs,
      last_timestamp_seconds: acc.lastTs,
      request_count: acc.requestCount,
      turn_count: turnCount,
      input_tokens: acc.inputTokens,
      output_tokens: acc.outputTokens,
      cached_tokens: acc.cachedTokens,
      cache_write_tokens: acc.cacheWriteTokens,
      total_tokens: acc.totalTokens,
      cache_hit_rate: cacheHitRate,
      estimated_usd: estimatedUsd,
      priced,
      has_unpriced: acc.unpricedCount > 0,
      primary_model: primaryModel,
      ...(displayName ? { primary_display_name: displayName } : {}),
      model_count: acc.modelStats.size,
      environment_kind: acc.envKind,
      environment_id: acc.envId,
      environment_label: acc.envLabel,
      account_email: acc.accountEmail,
      account_confidence: acc.accountConfidence,
      ...(outputTps !== null ? { output_tps: outputTps } : {}),
    };
    entries.push({ row, modelEfforts: acc.modelEfforts });
  }
  return entries;
}

export function sliceMaterializedConversationsPage(
  entries: readonly MaterializedConversationEntry[],
  sortBy: UsageConversationSortBy,
  offset: number,
  limit: number,
  rawQuery = '',
): UsageConversationsPage {
  const modelMatcher = createModelQueryMatcher(rawQuery);
  const rows: UsageConversationRow[] = [];
  for (const entry of entries) {
    if (!matchesConversationSearchQuery(entry.row, entry.modelEfforts, rawQuery, modelMatcher)) continue;
    rows.push(entry.row);
  }

  rows.sort((a, b) => {
    if (sortBy === 'cost') {
      const aVal = a.estimated_usd ?? -1;
      const bVal = b.estimated_usd ?? -1;
      if (bVal !== aVal) return bVal - aVal;
      if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
      if (b.last_timestamp_seconds !== a.last_timestamp_seconds)
        return b.last_timestamp_seconds - a.last_timestamp_seconds;
      return a.conversation_id.localeCompare(b.conversation_id);
    }
    if (sortBy === 'tokens') {
      if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
      const aVal = a.estimated_usd ?? -1;
      const bVal = b.estimated_usd ?? -1;
      if (bVal !== aVal) return bVal - aVal;
      if (b.last_timestamp_seconds !== a.last_timestamp_seconds)
        return b.last_timestamp_seconds - a.last_timestamp_seconds;
      return a.conversation_id.localeCompare(b.conversation_id);
    }
    if (sortBy === 'requests') {
      if (b.request_count !== a.request_count) return b.request_count - a.request_count;
      if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
      if (b.last_timestamp_seconds !== a.last_timestamp_seconds)
        return b.last_timestamp_seconds - a.last_timestamp_seconds;
      return a.conversation_id.localeCompare(b.conversation_id);
    }
    if (b.last_timestamp_seconds !== a.last_timestamp_seconds)
      return b.last_timestamp_seconds - a.last_timestamp_seconds;
    if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
    return a.conversation_id.localeCompare(b.conversation_id);
  });

  const safeOffset = Math.max(0, Math.floor(offset) || 0);
  const safeLimit = Math.min(500, Math.max(1, Math.floor(limit) || 100));
  const slice = rows.slice(safeOffset, safeOffset + safeLimit);
  return {
    rows: slice,
    total: rows.length,
    offset: safeOffset,
    limit: safeLimit,
    has_more: safeOffset + slice.length < rows.length,
    sort_by: sortBy,
  };
}

export function finalizeConversationsPage(
  buckets: Map<string, ConversationAccumulator>,
  sortBy: UsageConversationSortBy,
  offset: number,
  limit: number,
  options?: {
    query?: string;
    metadataIndex?: ConversationMetadataIndex;
  },
): UsageConversationsPage {
  const entries = materializeConversationEntries(buckets, options?.metadataIndex ?? EMPTY_CONVERSATION_METADATA_INDEX);
  return sliceMaterializedConversationsPage(entries, sortBy, offset, limit, options?.query ?? '');
}

export function queryInMemoryUsageConversationsPage(input: {
  snapshot: {
    summary: {
      generated_at: number;
      snapshot_id?: string;
      availability?: string;
      scan_scope_description?: string;
      selected_account_id?: string;
      selected_environment_id?: string;
      custom_range?: CustomDateRange;
    };
    events: readonly GenerationEvent[];
    prices: Record<string, ApiPricing>;
    rawPricing?: Record<string, ApiPricingEntry>;
  };
  period: string;
  query: string;
  sortBy?: UsageConversationSortBy;
  offset: number;
  limit: number;
  accountId?: string;
  environmentId?: string;
  customRange?: CustomDateRange;
  summariesDbPath?: string;
  knownAccounts: readonly { id: string; email?: string }[];
  resolvePricing: (
    pricingSource: Record<string, ApiPricing> | Record<string, ApiPricingEntry>,
    model: string,
    timestampSeconds: number,
  ) => ApiPricing | null;
  resolveCost: (event: GenerationEvent, price: ApiPricing | null) => number | null;
}) {
  const {
    snapshot,
    period,
    query,
    sortBy,
    offset,
    limit,
    accountId,
    environmentId,
    customRange,
    summariesDbPath,
    knownAccounts,
    resolvePricing,
    resolveCost,
  } = input;

  const { summary, prices, rawPricing } = snapshot;
  const snapshotAccountId = summary.selected_account_id ?? 'all';
  if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
    throw Error(bt('usage.err.snapshot_account_mismatch'));
  }
  const snapshotEnvId = summary.selected_environment_id ?? 'all';
  if (environmentId && snapshotEnvId !== 'all' && environmentId !== snapshotEnvId) {
    throw Error(bt('usage.err.snapshot_account_mismatch'));
  }
  const effectiveAccountId = accountId ?? snapshotAccountId;
  const effectiveEnvironmentId = environmentId ?? snapshotEnvId;
  const effectiveCustomRange = period === 'custom' ? (customRange ?? summary.custom_range) : undefined;
  if (period === 'custom' && !effectiveCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const bounds = resolveLocalPeriodBounds(summary.generated_at * 1000);
  const start = period === '7d' ? bounds.sevenDaysDate : period === '30d' ? bounds.thirtyDaysDate : bounds.todayDate;
  const cutoff =
    period === 'custom' && effectiveCustomRange
      ? effectiveCustomRange.startSec
      : period === 'all'
        ? 0
        : start.getTime() / 1000;
  const upper =
    period === 'custom' && effectiveCustomRange
      ? effectiveCustomRange.endExclusiveSec
      : bounds.tomorrowDate.getTime() / 1000;

  let targetEmail = '';
  const filterBySpecificAccount = Boolean(
    effectiveAccountId && effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed',
  );
  const effectiveIsEmailForm = filterBySpecificAccount && effectiveAccountId.includes('@');
  if (filterBySpecificAccount) {
    const conflictingEmails = collectConflictingEmailsFromEvents(snapshot.events, knownAccounts);
    const targetOpt = knownAccounts.find(
      (a) =>
        a.id === effectiveAccountId ||
        (effectiveIsEmailForm && a.email && a.email.toLowerCase() === effectiveAccountId.toLowerCase()),
    );
    const rawEmail = targetOpt?.email?.toLowerCase() || (effectiveIsEmailForm ? effectiveAccountId.toLowerCase() : '');
    targetEmail = !effectiveIsEmailForm && rawEmail && conflictingEmails.has(rawEmail) ? '' : rawEmail;
  }
  const filterByEnv = Boolean(effectiveEnvironmentId && effectiveEnvironmentId !== 'all');
  const pricingSource = rawPricing ?? prices;
  const metadataIndex = loadConversationMetadataIndex(summariesDbPath);
  const buckets = new Map<string, ConversationAccumulator>();

  for (const e of snapshot.events) {
    if (period !== 'all') {
      if (period === 'custom' && e.timestamp_seconds <= 0) continue;
      if (e.timestamp_seconds < cutoff || e.timestamp_seconds >= upper) continue;
    }
    if (
      effectiveAccountId !== 'all' &&
      !matchesUsageAccountFilter(
        e.account_id,
        typeof e.account_email === 'string' ? e.account_email.trim().toLowerCase() : '',
        effectiveAccountId,
        targetEmail,
      )
    ) {
      continue;
    }
    if (filterByEnv && normalizeEventEnvironment(e).id !== effectiveEnvironmentId) continue;
    const { resolved: resolvedModel, effort: resolvedEffort } = resolveHydratedModelInfo(
      e.model,
      e.thinking_effort,
    );
    const price = resolvePricing(pricingSource, resolvedModel, e.timestamp_seconds);
    const cost = resolveCost(e, price);
    accumulateConversationEvent(buckets, e, resolvedModel, cost, metadataIndex, resolvedEffort ?? '');
  }

  const page = finalizeConversationsPage(buckets, normalizeConversationSortBy(sortBy), offset, limit, {
    query,
    metadataIndex,
  });
  return {
    ...page,
    generated_at: summary.generated_at,
    snapshot_id: summary.snapshot_id,
    availability: summary.availability,
    scope: summary.scan_scope_description,
  };
}
