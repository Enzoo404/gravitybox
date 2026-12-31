import type { DatabaseSync } from 'node:sqlite';
import { normalizeEventEnvironment } from '../usage-types.js';
import { resolveNonAnonymousTupleConversationId } from './aggregate-events-helpers.js';
import type { ConversationAccumulator } from './conversation-aggregator.js';
import {
  derivePublicConversationId,
  derivePublicConversationIdForRootUuid,
  extractLocalConversationUuid,
  resolveConversationSourceKind,
} from './conversation-id.js';
import type { ConversationMetadataIndex } from './conversation-metadata.js';
import { rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';

export type ConversationRawTuple = readonly [string, string, string, string, string, string];

export interface CachedConversationTupleIndex {
  hasAnonymousRows: boolean;
  byConvId: Map<string, ConversationRawTuple[] | null>;
  anonEventKeysByConvId: Map<string, string[] | null>;
  anonIndexComplete: boolean;
}

export const MAX_CACHED_CONV_TUPLES_PER_CONV = 24;
export const MAX_CACHED_ANON_KEYS_PER_CONV = 64;
export const MAX_CACHED_ANON_KEYS_TOTAL = 8_192;

export function recordCachedAnonymousEventKey(
  map: Map<string, string[] | null>,
  state: { total: number; complete: boolean },
  convId: string,
  eventKey: string,
): void {
  if (!eventKey) {
    state.complete = false;
    map.set(convId, null);
    return;
  }
  const existing = map.get(convId);
  if (existing === null) return;
  if (!existing) {
    if (state.total >= MAX_CACHED_ANON_KEYS_TOTAL) {
      state.complete = false;
      map.set(convId, null);
      return;
    }
    map.set(convId, [eventKey]);
    state.total += 1;
    return;
  }
  if (existing.includes(eventKey)) return;
  if (existing.length >= MAX_CACHED_ANON_KEYS_PER_CONV || state.total >= MAX_CACHED_ANON_KEYS_TOTAL) {
    state.complete = false;
    map.set(convId, null);
    return;
  }
  existing.push(eventKey);
  state.total += 1;
}

const UUID_DB_GLOB =
  "'[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].[dp]b'";

const ASCII_WS_TRIM = "' ' || char(9) || char(10) || char(13)";

const VALID_ACCOUNT_CONFIDENCES = new Set(['observed', 'inferred', 'unknown', 'legacy']);

export interface ConversationsSqlPushdownParams {
  db: DatabaseSync;
  revision: number;
  rateRevision: number;
  whereSql: string;
  params: ReadonlyArray<string | number>;
  scanHint: string;
  hasProfiles: boolean;
  metadataIndex: ConversationMetadataIndex;
}

export type ConversationsSqlPushdownResult =
  | { applied: false }
  | {
      applied: true;
      buckets: Map<string, ConversationAccumulator>;
      tupleIndex: CachedConversationTupleIndex;
    };

/**
 * Guarded SQLite `GROUP BY` pushdown for v3 `ledgerConversationsPage`.
 * Collapses per-event rows in C/SQLite when rate locks are reconciled for the exact
 * `(revision, rateRevision)` pair and a fast probe confirms no rows in scope require
 * legacy lock inheritance or JS-side sentinel/cache-write repair.
 */
export function tryRunConversationsSqlPushdown(ctx: ConversationsSqlPushdownParams): ConversationsSqlPushdownResult {
  const { db, revision, rateRevision, whereSql, params, scanHint, hasProfiles, metadataIndex } = ctx;
  const expectedRevStamp = `${revision}:${rateRevision}`;
  let ratesReconciledForCurrentRev = false;
  let ratesCleanForCurrentRev = false;
  try {
    const metaRows = db
      .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')")
      .all() as Array<{ key?: unknown; value?: unknown }>;
    for (const row of metaRows) {
      if (row.key === 'rates_reconciled_rev' && row.value === expectedRevStamp) {
        ratesReconciledForCurrentRev = true;
      } else if (row.key === 'rates_clean_rev' && row.value === expectedRevStamp) {
        ratesCleanForCurrentRev = true;
      }
    }
  } catch {
    return { applied: false };
  }
  if (!ratesReconciledForCurrentRev) {
    return { applied: false };
  }

  if (!ratesCleanForCurrentRev) {
    const profileJoin = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    const needsJsPricing = db
      .prepare(
        `SELECT 1 AS hit
         FROM events ei${scanHint}
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         ${profileJoin}
         WHERE ${whereSql} AND ei.timestamp > 0 AND (
           (l.event_key IS NULL AND ei.legacy_event_key <> '') OR
           (l.event_key IS NOT NULL AND (
             l.usd IS NULL OR
             l.usd < 0 OR
             NOT json_valid(${priceExpr}) OR
             (
               COALESCE(json_extract(${priceExpr}, '$.provenance.verification'), '') NOT IN ('user', 'confirmed') AND
               COALESCE(json_extract(${priceExpr}, '$.input'), -1) = 0 AND
               COALESCE(json_extract(${priceExpr}, '$.output'), -1) = 0 AND
               COALESCE(json_extract(${priceExpr}, '$.cached'), -1) = 0 AND
               COALESCE(json_extract(${priceExpr}, '$.cacheWrite'), 0) = 0
             ) OR
             (ei.cache_write_tokens > 0 AND (
               json_extract(${priceExpr}, '$.cacheWrite') IS NULL OR
               json_extract(${priceExpr}, '$.cacheWrite') < 0 OR
               (
                 json_extract(${priceExpr}, '$.contextTiers') IS NOT NULL AND
                 EXISTS (
                   SELECT 1 FROM json_each(${priceExpr}, '$.contextTiers') jt
                   WHERE json_extract(jt.value, '$.cacheWrite') IS NOT NULL
                     AND json_extract(jt.value, '$.cacheWrite') < 0
                 )
               )
             ))
           ))
         )
         LIMIT 1`,
      )
      .get(...params);
    if (needsJsPricing) {
      return { applied: false };
    }
  }

  const anonKeyExpr = `CASE WHEN (
    TRIM(ei.trajectory_id, ${ASCII_WS_TRIM}) <> '' OR
    (
      LOWER(TRIM(ei.db_file, ${ASCII_WS_TRIM})) <> 'token_usage_archive.db' AND (
        TRIM(ei.source_id, ${ASCII_WS_TRIM}) <> '' OR
        LOWER(TRIM(ei.db_file, ${ASCII_WS_TRIM})) GLOB ${UUID_DB_GLOB}
      )
    )
  ) THEN '' ELSE ei.event_key END`;

  const groupSql = `SELECT ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file,
       ei.model, ei.thinking_effort, ei.account_email, ei.account_confidence,
       ${anonKeyExpr} AS anon_key,
       COUNT(*) AS req_cnt,
       MIN(ei.event_key) AS sample_event_key,
       MIN(ei.timestamp) AS raw_min_ts,
       MIN(CASE WHEN ei.timestamp > 0 THEN ei.timestamp END) AS min_pos_ts,
       MAX(ei.timestamp) AS max_ts,
       MIN(ei.total_tokens) AS sample_tot_tok,
       TOTAL(MAX(0, ei.input_tokens)) AS in_tok,
       TOTAL(MAX(0, ei.output_tokens)) AS out_tok,
       TOTAL(MAX(0, ei.cached_tokens)) AS ca_tok,
       TOTAL(MAX(0, ei.cache_write_tokens)) AS cw_tok,
       TOTAL(MAX(0, ei.total_tokens)) AS tot_tok,
       SUM(CASE WHEN ei.timestamp > 0 AND l.event_key IS NOT NULL THEN 1 ELSE 0 END) AS priced_cnt,
       SUM(CASE WHEN ei.timestamp <= 0 OR l.event_key IS NULL THEN 1 ELSE 0 END) AS unpriced_cnt,
       TOTAL(CASE WHEN ei.timestamp > 0 AND l.event_key IS NOT NULL THEN l.usd ELSE 0 END) AS sum_usd,
       TOTAL(CASE WHEN ei.output_tokens >= 10 AND ei.streaming_duration_seconds >= 0.1 THEN ei.output_tokens ELSE 0 END) AS spd_out,
       TOTAL(CASE WHEN ei.output_tokens >= 10 AND ei.streaming_duration_seconds >= 0.1 THEN ei.streaming_duration_seconds ELSE 0 END) AS spd_dur,
       GROUP_CONCAT(DISTINCT CASE WHEN typeof(ei.turn_index)='integer' AND ei.turn_index >= 0 THEN ei.turn_index END) AS turn_indices
FROM events ei${scanHint}
LEFT JOIN rate_locks l ON l.event_key=ei.event_key
WHERE ${whereSql}
GROUP BY ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file,
         ei.model, ei.thinking_effort, ei.account_email, ei.account_confidence, anon_key`;

  const groupedRows = db.prepare(groupSql).all(...params) as Array<Record<string, unknown>>;
  const buckets = new Map<string, ConversationAccumulator>();
  const latestMetaByConvId = new Map<string, { lastEmailTs: number; lastEnvTs: number }>();
  const tupleSetsByConvId = new Map<string, Map<string, ConversationRawTuple> | null>();
  const anonEventKeysByConvId = new Map<string, string[] | null>();
  const anonKeyState = { total: 0, complete: true };
  let scopeHasAnonymousRows = false;

  for (const g of groupedRows) {
    const reqCnt = Number(g.req_cnt ?? 0);
    if (reqCnt <= 0) continue;

    const tupleConvId = resolveNonAnonymousTupleConversationId(g, metadataIndex.parentMap);
    if (tupleConvId === null && reqCnt > 1) {
      // Extremely rare fallback (e.g., Unicode non-ASCII whitespace trimmed by JS but not ASCII SQL TRIM):
      // bail out cleanly to the exact row-by-row JS streaming path.
      return { applied: false };
    }

    const rawModel = String(g.model ?? '');
    const rawEffort = typeof g.thinking_effort === 'string' && g.thinking_effort ? g.thinking_effort : undefined;
    const { resolved: resolvedModel, effort: hydratedEffort } = resolveHydratedModelInfo(rawModel, rawEffort);
    const effortKey = hydratedEffort || (rawEffort ? rawEffort.trim() : '');

    const envKindRaw = typeof g.env_kind === 'string' && g.env_kind === 'ssh' ? 'ssh' : 'local';
    const envIdRaw = typeof g.env_id === 'string' && g.env_id ? g.env_id : 'local';
    const envLabelRaw = typeof g.env_label === 'string' ? g.env_label : '';
    const env = normalizeEventEnvironment({
      environment_kind: envKindRaw,
      environment_id: envIdRaw,
      environment_label: envLabelRaw,
    });

    const identityLike = {
      env_kind: envKindRaw,
      env_id: envIdRaw,
      env_label: envLabelRaw,
      trajectory_id: g.trajectory_id,
      source_id: g.source_id,
      db_file: g.db_file,
      event_key: g.sample_event_key,
      timestamp_seconds: Number(g.raw_min_ts ?? 0),
      model: rawModel,
      total_tokens: Number(g.sample_tot_tok ?? 0),
    };
    const localUuid = extractLocalConversationUuid(identityLike);
    const rootUuid = localUuid ? metadataIndex.resolveRootUuid(localUuid) : null;
    const isSubagent = Boolean(localUuid && rootUuid && rootUuid !== localUuid);
    const convId =
      tupleConvId ??
      (rootUuid
        ? derivePublicConversationIdForRootUuid(rootUuid)
        : derivePublicConversationId(identityLike, metadataIndex.parentMap));
    const sourceKind = resolveConversationSourceKind(identityLike);

    const rawMinTs = Number(g.raw_min_ts ?? 0);
    const minPosTs = g.min_pos_ts !== null && g.min_pos_ts !== undefined ? Number(g.min_pos_ts) : null;
    const groupFirstTs =
      minPosTs !== null && Number.isFinite(minPosTs) ? minPosTs : Number.isFinite(rawMinTs) ? rawMinTs : 0;
    const maxTsRaw = Number(g.max_ts ?? 0);
    const groupMaxTs = Number.isFinite(maxTsRaw) ? maxTsRaw : 0;

    const accountEmail = typeof g.account_email === 'string' && g.account_email ? g.account_email : null;
    const rawConf = typeof g.account_confidence === 'string' ? g.account_confidence : '';
    const validConf = VALID_ACCOUNT_CONFIDENCES.has(rawConf) ? rawConf : undefined;

    let acc = buckets.get(convId);
    let latestMeta = latestMetaByConvId.get(convId);
    if (!acc || !latestMeta) {
      acc = {
        conversationId: convId,
        rootUuid,
        sourceKind,
        subagentUuids: new Set<string>(),
        firstTs: groupFirstTs,
        lastTs: groupMaxTs,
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
        accountEmail,
        accountConfidence: validConf ?? 'unknown',
      };
      latestMeta = {
        lastEmailTs: accountEmail ? groupMaxTs : Number.NEGATIVE_INFINITY,
        lastEnvTs: env.label ? groupMaxTs : Number.NEGATIVE_INFINITY,
      };
      buckets.set(convId, acc);
      latestMetaByConvId.set(convId, latestMeta);
    } else {
      if (!acc.rootUuid && rootUuid) acc.rootUuid = rootUuid;
      if (groupFirstTs > 0 && (acc.firstTs <= 0 || groupFirstTs < acc.firstTs)) {
        acc.firstTs = groupFirstTs;
      }
      if (groupMaxTs > acc.lastTs) {
        acc.lastTs = groupMaxTs;
      }
      if (accountEmail && (!acc.accountEmail || groupMaxTs > latestMeta.lastEmailTs)) {
        acc.accountEmail = accountEmail;
        if (validConf) acc.accountConfidence = validConf;
        latestMeta.lastEmailTs = groupMaxTs;
      }
      if (env.label && (!acc.envLabel || groupMaxTs > latestMeta.lastEnvTs)) {
        acc.envLabel = env.label;
        latestMeta.lastEnvTs = groupMaxTs;
      }
    }

    if (isSubagent && localUuid) {
      acc.subagentUuids.add(localUuid);
    }

    acc.requestCount += reqCnt;
    acc.inputTokens += Number(g.in_tok ?? 0);
    acc.outputTokens += Number(g.out_tok ?? 0);
    acc.cachedTokens += Number(g.ca_tok ?? 0);
    acc.cacheWriteTokens += Number(g.cw_tok ?? 0);
    const totTok = Number(g.tot_tok ?? 0);
    acc.totalTokens += totTok;
    acc.pricedCount += Number(g.priced_cnt ?? 0);
    acc.unpricedCount += Number(g.unpriced_cnt ?? 0);
    acc.usdSum += Number(g.sum_usd ?? 0);
    acc.tpsOutputSum += Number(g.spd_out ?? 0);
    acc.tpsDurationSum += Number(g.spd_dur ?? 0);

    const turnIndicesRaw = typeof g.turn_indices === 'string' ? g.turn_indices : '';
    if (turnIndicesRaw) {
      const parts = turnIndicesRaw.split(',');
      for (const part of parts) {
        const turnIdx = Number(part);
        if (!Number.isSafeInteger(turnIdx) || turnIdx < 0) continue;
        if (!isSubagent) {
          acc.parentTurnIndices.add(turnIdx);
        } else {
          acc.fallbackTurnKeys.add(`${localUuid ?? 'sub'}:${turnIdx}`);
        }
      }
    }

    const prevModel = acc.modelStats.get(resolvedModel);
    if (prevModel) {
      prevModel.tokens += totTok;
      prevModel.count += reqCnt;
    } else {
      acc.modelStats.set(resolvedModel, { tokens: totTok, count: reqCnt });
    }
    let effortSet = acc.modelEfforts.get(resolvedModel);
    if (!effortSet) {
      effortSet = new Set<string>();
      acc.modelEfforts.set(resolvedModel, effortSet);
    }
    effortSet.add(effortKey);

    if (tupleConvId === null) {
      scopeHasAnonymousRows = true;
      const sampleKey = typeof g.sample_event_key === 'string' ? g.sample_event_key : '';
      recordCachedAnonymousEventKey(anonEventKeysByConvId, anonKeyState, convId, sampleKey);
    } else {
      const existingMap = tupleSetsByConvId.get(tupleConvId);
      if (existingMap !== null) {
        const t0 = String(g.env_kind ?? 'local');
        const t1 = String(g.env_id ?? 'local');
        const t2 = String(g.env_label ?? '');
        const t3 = String(g.trajectory_id ?? '');
        const t4 = String(g.source_id ?? '');
        const t5 = String(g.db_file ?? '');
        const tupleKey = `${t0}\0${t1}\0${t2}\0${t3}\0${t4}\0${t5}`;
        let map = existingMap;
        if (!map) {
          map = new Map<string, ConversationRawTuple>();
          tupleSetsByConvId.set(tupleConvId, map);
        }
        if (!map.has(tupleKey)) {
          if (map.size >= MAX_CACHED_CONV_TUPLES_PER_CONV) {
            tupleSetsByConvId.set(tupleConvId, null);
          } else {
            map.set(tupleKey, [t0, t1, t2, t3, t4, t5]);
          }
        }
      }
    }
  }

  const byConvId = new Map<string, ConversationRawTuple[] | null>();
  for (const [cid, tMap] of tupleSetsByConvId.entries()) {
    byConvId.set(cid, tMap ? [...tMap.values()] : null);
  }
  return {
    applied: true,
    buckets,
    tupleIndex: {
      hasAnonymousRows: scopeHasAnonymousRows,
      byConvId,
      anonEventKeysByConvId,
      anonIndexComplete: anonKeyState.complete,
    },
  };
}
