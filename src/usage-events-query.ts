import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { bt } from './i18n.js';
import { getUsageModelDisplayName } from './model-catalog.js';
import type { ApiPricing, ApiPricingEntry } from './pricing.js';
import {
  collectConflictingEmailsFromEvents,
  createModelQueryMatcher,
  matchesUsageAccountFilter,
} from './usage-aggregate.js';
import {
  derivePublicConversationId,
  normalizePublicConversationIdFilter,
} from './usage/conversation-id.js';
import { loadConversationMetadataIndex } from './usage/conversation-metadata.js';
import { resolveHydratedModelInfo } from './usage/model-hydration-cache.js';
import type { LedgerEvent } from './usage-ledger.js';
import { computeEventOutputTps, resolveLocalPeriodBounds, roundOutputTps } from './usage-speed.js';
import {
  normalizeEventEnvironment,
  type CustomDateRange,
  type GenerationEvent,
  type TokenUsageSummary,
} from './usage-types.js';

export interface InMemoryUsageSnapshot {
  summary: TokenUsageSummary;
  events: readonly GenerationEvent[];
  prices: Record<string, ApiPricing>;
  rawPricing?: Record<string, ApiPricingEntry>;
}

export interface InMemoryUsageEventsQueryInput {
  snapshot: InMemoryUsageSnapshot;
  period: string;
  query: string;
  offset: number;
  limit: number;
  accountId?: string;
  environmentId?: string;
  customRange?: CustomDateRange;
  cursor?: string;
  conversationId?: string;
  summariesDbPath?: string;
  knownAccounts: readonly { id: string; email?: string }[];
  memoryCursorKey: Buffer;
  resolvePricing: (
    pricingSource: Record<string, ApiPricing> | Record<string, ApiPricingEntry>,
    model: string,
    timestampSeconds: number,
  ) => ApiPricing | null;
  resolveCost: (event: GenerationEvent, price: ApiPricing | null) => number | null;
}

export function queryInMemoryUsageEventsPage(input: InMemoryUsageEventsQueryInput) {
  const {
    snapshot,
    period,
    query,
    offset,
    limit,
    accountId,
    environmentId,
    customRange,
    cursor,
    conversationId,
    summariesDbPath,
    knownAccounts,
    memoryCursorKey,
    resolvePricing,
    resolveCost,
  } = input;

  const { summary, prices, rawPricing } = snapshot;
  const snapshotAccountId: string = summary.selected_account_id ?? 'all';
  if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
    throw Error(bt('usage.err.snapshot_account_mismatch'));
  }
  const snapshotEnvId: string = summary.selected_environment_id ?? 'all';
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
  const start = period === '7d'
    ? bounds.sevenDaysDate
    : period === '30d'
      ? bounds.thirtyDaysDate
      : bounds.todayDate;
  const cutoff = period === 'custom' && effectiveCustomRange
    ? effectiveCustomRange.startSec
    : (period === 'all' ? 0 : start.getTime() / 1000);
  const end = bounds.tomorrowDate;
  const upper = period === 'custom' && effectiveCustomRange
    ? effectiveCustomRange.endExclusiveSec
    : (end.getTime() / 1000);

  const matcher = createModelQueryMatcher(query);
  let targetEmail = '';
  const filterBySpecificAccount = Boolean(effectiveAccountId && effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed');
  const effectiveIsEmailForm = filterBySpecificAccount && effectiveAccountId.includes('@');
  if (filterBySpecificAccount) {
    const conflictingEmails = collectConflictingEmailsFromEvents(snapshot.events, knownAccounts);
    const targetOpt = knownAccounts.find(
      (a) => a.id === effectiveAccountId || (effectiveIsEmailForm && a.email && a.email.toLowerCase() === effectiveAccountId.toLowerCase()),
    );
    const rawEmail = targetOpt?.email?.toLowerCase() || (effectiveIsEmailForm ? effectiveAccountId.toLowerCase() : '');
    targetEmail = !effectiveIsEmailForm && rawEmail && conflictingEmails.has(rawEmail) ? '' : rawEmail;
  }
  const filterByEnv = Boolean(effectiveEnvironmentId && effectiveEnvironmentId !== 'all');
  const effectiveConvId = normalizePublicConversationIdFilter(conversationId);
  const hasInvalidConvId = typeof conversationId === 'string' && conversationId.trim().length > 0 && !effectiveConvId;
  const convParentMap = effectiveConvId ? loadConversationMetadataIndex(summariesDbPath).parentMap : undefined;
  const events: GenerationEvent[] = [];
  if (!hasInvalidConvId) {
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
      if (effectiveConvId && derivePublicConversationId(e as LedgerEvent, convParentMap) !== effectiveConvId) continue;
      if (!matcher(e.model, e.thinking_effort)) continue;
      events.push(e);
    }
  }

  const scopeDigest = createHash('sha256').update(JSON.stringify([
    summary.snapshot_id,
    summary.generated_at,
    period,
    cutoff,
    upper,
    query,
    effectiveAccountId,
    targetEmail,
    effectiveEnvironmentId,
    effectiveConvId ?? (hasInvalidConvId ? '__invalid__' : ''),
    events.length,
  ])).digest('base64url');

  const signOffset = (nextOffset: number) =>
    createHmac('sha256', memoryCursorKey)
      .update(JSON.stringify([scopeDigest, nextOffset]))
      .digest('base64url');

  let safeOffset = Math.max(0, Math.floor(offset) || 0);
  if (typeof cursor === 'string' && cursor.trim()) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor.trim(), 'base64url').toString('utf8')) as Record<string, unknown>;
      const nextOffset = parsed.nextOffset;
      if (
        parsed.k !== 'mem'
        || parsed.f !== scopeDigest
        || typeof parsed.sig !== 'string'
        || typeof nextOffset !== 'number'
        || !Number.isSafeInteger(nextOffset)
        || nextOffset < 0
        || nextOffset >= events.length
      ) {
        throw new Error();
      }
      const actual = Buffer.from(parsed.sig);
      const expected = Buffer.from(signOffset(nextOffset));
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      safeOffset = nextOffset;
    } catch {
      throw Error(bt('usage.err.snapshot_expired'));
    }
  }

  const safeLimit = Math.min(500, Math.max(1, Math.floor(limit) || 200));
  const pricingSource = rawPricing ?? prices;
  const pageSlice: GenerationEvent[] = [];
  const startIdx = events.length - 1 - safeOffset;
  const endIdx = Math.max(-1, startIdx - safeLimit);
  for (let i = startIdx; i > endIdx; i -= 1) {
    pageSlice.push(events[i]!);
  }
  const rows = pageSlice.map((e) => {
    const { resolved: resolvedModel, effort: thinkingEffort } = resolveHydratedModelInfo(e.model, e.thinking_effort);
    const price = resolvePricing(pricingSource, resolvedModel, e.timestamp_seconds);
    const cost = resolveCost(e, price);
    const env = normalizeEventEnvironment(e);
    const outputTpsRaw = computeEventOutputTps(e);
    const outputTps = outputTpsRaw !== null ? roundOutputTps(outputTpsRaw) : null;
    const {
      event_key: _key,
      source_id: _source,
      legacy_event_key: _legacy,
      db_file: _dbFile,
      trajectory_id: _traj,
      execution: _exec,
      alias_environment_ids: _aliasEnvs,
      thinking_effort: _rawEffort,
      ...publicEvent
    } = e as LedgerEvent;
    const displayName = getUsageModelDisplayName(resolvedModel);
    return {
      ...publicEvent,
      model: resolvedModel,
      ...(displayName ? { displayName } : {}),
      ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
      ...(outputTps !== null ? { output_tps: outputTps } : {}),
      environment_kind: env.kind,
      environment_id: env.id,
      environment_label: env.label,
      account_email: e.account_email ?? null,
      account_confidence: e.account_confidence ?? 'unknown',
      estimated_usd: cost,
      priced: cost !== null,
    };
  });

  const hasMore = safeOffset + rows.length < events.length;
  const nextOffset = safeOffset + rows.length;
  const nextCursor = hasMore
    ? Buffer.from(JSON.stringify({ k: 'mem', nextOffset, f: scopeDigest, sig: signOffset(nextOffset) }), 'utf8').toString('base64url')
    : null;

  return {
    rows,
    total: events.length,
    offset: safeOffset,
    limit: safeLimit,
    next_cursor: nextCursor,
    has_more: hasMore,
    generated_at: summary.generated_at,
    snapshot_id: summary.snapshot_id,
    availability: summary.availability,
    scope: summary.scan_scope_description,
  };
}

const EVENTS_DIGEST_BATCH_SIZE = 64;

export function computeUsageEventsDigest(
  events: readonly GenerationEvent[],
  rateLocks: Record<string, { usd: number; price: ApiPricing }>,
): string {
  const hash = createHash('sha256');
  const lines: string[] = [];
  for (const ev of events) {
    lines.push(
      `${ev.model}|${ev.thinking_effort ?? ''}|${ev.timestamp_seconds}|${ev.input_tokens}|${ev.output_tokens}|${ev.cached_tokens}|${ev.cache_write_tokens ?? 0}|${ev.total_tokens}|${ev.streaming_duration_seconds ?? ''}|${ev.ttft_seconds ?? ''}\nlocked-cost:${ev.event_key ? rateLocks[ev.event_key]?.usd ?? 'unpriced' : 'unpriced'}\n`,
    );
    if (lines.length >= EVENTS_DIGEST_BATCH_SIZE) {
      hash.update(lines.join(''));
      lines.length = 0;
    }
  }
  if (lines.length > 0) {
    hash.update(lines.join(''));
  }
  return hash.digest('hex');
}
