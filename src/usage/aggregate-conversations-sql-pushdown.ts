import type { DatabaseSync } from 'node:sqlite';
import { normalizeEventEnvironment } from '../usage-types.js';
import {
  resolveConversationTupleIdentity,
  type ResolvedConversationTupleIdentity,
} from './aggregate-events-helpers.js';
import type { ConversationAccumulator } from './conversation-aggregator.js';
import { derivePublicConversationId } from './conversation-id.js';
import type { ConversationMetadataIndex } from './conversation-metadata.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import {
  probeScopeNeedsJsPricing,
  readPushdownRateMeta,
  stampLedgerRateMeta,
} from './rate-lock-pushdown-probe.js';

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

const CONV_GROUP_COL = {
  env_kind: 0,
  env_id: 1,
  env_label: 2,
  trajectory_id: 3,
  source_id: 4,
  db_file: 5,
  model: 6,
  thinking_effort: 7,
  anon_key: 8,
  latest_account_meta: 9,
  req_cnt: 10,
  sample_event_key: 11,
  raw_min_ts: 12,
  min_pos_ts: 13,
  max_ts: 14,
  sample_tot_tok: 15,
  in_tok: 16,
  out_tok: 17,
  ca_tok: 18,
  cw_tok: 19,
  tot_tok: 20,
  priced_cnt: 21,
  unpriced_cnt: 22,
  sum_usd: 23,
  spd_out: 24,
  spd_dur: 25,
  turn_indices: 26,
} as const;

function parseLatestAccountMeta(raw: unknown): { email: string | null; confidence: string | undefined; ts: number } {
  if (typeof raw !== 'string' || !raw) {
    return { email: null, confidence: undefined, ts: Number.NEGATIVE_INFINITY };
  }
  const sep1 = raw.indexOf('\x1f');
  if (sep1 < 0) return { email: null, confidence: undefined, ts: Number.NEGATIVE_INFINITY };
  const sep2 = raw.indexOf('\x1f', sep1 + 1);
  if (sep2 < 0) return { email: null, confidence: undefined, ts: Number.NEGATIVE_INFINITY };
  const tsVal = Number(raw.slice(0, sep1));
  const email = raw.slice(sep1 + 1, sep2) || null;
  const rawConf = raw.slice(sep2 + 1);
  return {
    email,
    confidence: VALID_ACCOUNT_CONFIDENCES.has(rawConf) ? rawConf : undefined,
    ts: Number.isFinite(tsVal) ? tsVal : 0,
  };
}

export interface ConversationsSqlPushdownParams {
  db: DatabaseSync;
  revision: number;
  rateRevision: number;
  whereSql: string;
  params: ReadonlyArray<string | number>;
  scanHint: string;
  hasProfiles: boolean;
  metadataIndex: ConversationMetadataIndex;
  /**
   * True only when the query covers the entire unfiltered active ledger (period='all',
   * accountId='all', environmentId='all', pinnedMaxSeq=null, liveFiles empty).
   * `rates_clean_rev` is stamped ONLY if the probe also confirms zero missing locks.
   */
  canStampCleanRev?: boolean;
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
 * Collapses per-event rows in C/SQLite using a 9-column GROUP BY, array-mode streaming,
 * and consecutive 6-tuple identity memoization when rate locks are reconciled for `(revision, rateRevision)`.
 */
export function tryRunConversationsSqlPushdown(ctx: ConversationsSqlPushdownParams): ConversationsSqlPushdownResult {
  const { db, revision, rateRevision, whereSql, params, scanHint, hasProfiles, metadataIndex, canStampCleanRev } = ctx;
  const expectedRevStamp = `${revision}:${rateRevision}`;
  const { ratesReconciledForCurrentRev, ratesCleanForCurrentRev } = readPushdownRateMeta(db, expectedRevStamp);
  if (!ratesReconciledForCurrentRev) {
    return { applied: false };
  }

  if (!ratesCleanForCurrentRev) {
    const probe = probeScopeNeedsJsPricing({
      db,
      table: 'events',
      scanHint,
      whereSql,
      params,
      hasProfiles,
      allowMissingNonLegacyLock: true,
      checkMissingLockForCleanStamp: Boolean(canStampCleanRev),
    });
    if (probe.needsJsPricing) {
      return { applied: false };
    }
    if (canStampCleanRev && !probe.hasAnyMissingLock) {
      stampLedgerRateMeta(db, 'rates_clean_rev', expectedRevStamp);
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

  const latestAccountExpr =
    "MAX(CASE WHEN ei.account_email <> '' THEN printf('%020d', CASE WHEN ei.timestamp > 0 THEN ei.timestamp ELSE 0 END) || char(31) || ei.account_email || char(31) || ei.account_confidence END)";

  const groupSql = `SELECT ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file,
       ei.model, ei.thinking_effort,
       ${anonKeyExpr} AS anon_key,
       ${latestAccountExpr} AS latest_account_meta,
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
         ei.model, ei.thinking_effort, anon_key`;

  const stmt = db.prepare(groupSql);
  const canReturnArrays =
    typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
  if (canReturnArrays) {
    (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
  }

  const buckets = new Map<string, ConversationAccumulator>();
  const latestMetaByConvId = new Map<string, { lastEmailTs: number; lastEnvTs: number }>();
  const tupleSetsByConvId = new Map<string, Map<string, ConversationRawTuple> | null>();
  const anonEventKeysByConvId = new Map<string, string[] | null>();
  const anonKeyState = { total: 0, complete: true };
  let scopeHasAnonymousRows = false;

  // Consecutive non-anonymous 6-tuple memoization across sibling (model, thinking_effort) rows.
  let prevTupleValid = false;
  let prevT0 = '';
  let prevT1 = '';
  let prevT2 = '';
  let prevT3 = '';
  let prevT4 = '';
  let prevT5 = '';
  let prevIdentity: ResolvedConversationTupleIdentity | null = null;
  let prevEnv: { kind: 'local' | 'ssh'; id: string; label: string } | null = null;
  let prevAcc: ConversationAccumulator | null = null;
  let prevLatestMeta: { lastEmailTs: number; lastEnvTs: number } | null = null;

  const C = CONV_GROUP_COL;
  const resolveRootUuidFn = (uuid: string) => metadataIndex.resolveRootUuid(uuid);

  for (const rawRow of stmt.iterate(...params) as Iterable<unknown>) {
    const arr = canReturnArrays ? (rawRow as unknown[]) : null;
    const obj = arr ? null : (rawRow as Record<string, unknown>);
    const reqCnt = Number((arr ? arr[C.req_cnt] : obj!.req_cnt) ?? 0);
    if (reqCnt <= 0) continue;

    const rawEnvKind = arr ? arr[C.env_kind] : obj!.env_kind;
    const rawEnvId = arr ? arr[C.env_id] : obj!.env_id;
    const rawEnvLabel = arr ? arr[C.env_label] : obj!.env_label;
    const rawTrajId = arr ? arr[C.trajectory_id] : obj!.trajectory_id;
    const rawSourceId = arr ? arr[C.source_id] : obj!.source_id;
    const rawDbFile = arr ? arr[C.db_file] : obj!.db_file;
    const t0 = String(rawEnvKind ?? 'local');
    const t1 = String(rawEnvId ?? 'local');
    const t2 = String(rawEnvLabel ?? '');
    const t3 = String(rawTrajId ?? '');
    const t4 = String(rawSourceId ?? '');
    const t5 = String(rawDbFile ?? '');

    const sameConsecutiveTuple =
      prevTupleValid &&
      t0 === prevT0 &&
      t1 === prevT1 &&
      t2 === prevT2 &&
      t3 === prevT3 &&
      t4 === prevT4 &&
      t5 === prevT5;

    const rawModelVal = arr ? arr[C.model] : obj!.model;
    const rawEffortVal = arr ? arr[C.thinking_effort] : obj!.thinking_effort;
    const rawModel = String(rawModelVal ?? '');
    const rawEffort = typeof rawEffortVal === 'string' && rawEffortVal ? rawEffortVal : undefined;
    const { resolved: resolvedModel, effort: hydratedEffort } = resolveHydratedModelInfo(rawModel, rawEffort);
    const effortKey = hydratedEffort || (rawEffort ? rawEffort.trim() : '');

    const rawMinTsVal = arr ? arr[C.raw_min_ts] : obj!.raw_min_ts;
    const minPosTsVal = arr ? arr[C.min_pos_ts] : obj!.min_pos_ts;
    const maxTsVal = arr ? arr[C.max_ts] : obj!.max_ts;
    const rawMinTs = Number(rawMinTsVal ?? 0);
    const minPosTs = minPosTsVal !== null && minPosTsVal !== undefined ? Number(minPosTsVal) : null;
    const groupFirstTs =
      minPosTs !== null && Number.isFinite(minPosTs) ? minPosTs : Number.isFinite(rawMinTs) ? rawMinTs : 0;
    const maxTsRaw = Number(maxTsVal ?? 0);
    const groupMaxTs = Number.isFinite(maxTsRaw) ? maxTsRaw : 0;

    const accountMeta = parseLatestAccountMeta(arr ? arr[C.latest_account_meta] : obj!.latest_account_meta);

    let identity: ResolvedConversationTupleIdentity;
    let env: { kind: 'local' | 'ssh'; id: string; label: string };
    let convId: string;
    let acc: ConversationAccumulator;
    let latestMeta: { lastEmailTs: number; lastEnvTs: number };

    if (sameConsecutiveTuple && prevIdentity && prevEnv && prevAcc && prevLatestMeta) {
      identity = prevIdentity;
      env = prevEnv;
      convId = identity.convId!;
      acc = prevAcc;
      latestMeta = prevLatestMeta;
      if (groupFirstTs > 0 && (acc.firstTs <= 0 || groupFirstTs < acc.firstTs)) {
        acc.firstTs = groupFirstTs;
      }
      if (groupMaxTs > acc.lastTs) {
        acc.lastTs = groupMaxTs;
      }
      if (accountMeta.email && (!acc.accountEmail || accountMeta.ts > latestMeta.lastEmailTs)) {
        acc.accountEmail = accountMeta.email;
        if (accountMeta.confidence) acc.accountConfidence = accountMeta.confidence;
        latestMeta.lastEmailTs = accountMeta.ts;
      }
      if (env.label && (!acc.envLabel || groupMaxTs > latestMeta.lastEnvTs)) {
        acc.envLabel = env.label;
        latestMeta.lastEnvTs = groupMaxTs;
      }
    } else {
      const envKindRaw: 'local' | 'ssh' = t0 === 'ssh' ? 'ssh' : 'local';
      const envIdRaw = t1 || 'local';
      const envLabelRaw = t2;
      const sampleEventKeyVal = arr ? arr[C.sample_event_key] : obj!.sample_event_key;
      const sampleTotTokVal = arr ? arr[C.sample_tot_tok] : obj!.sample_tot_tok;
      const identityLike = {
        env_kind: envKindRaw,
        env_id: envIdRaw,
        env_label: envLabelRaw,
        trajectory_id: rawTrajId,
        source_id: rawSourceId,
        db_file: rawDbFile,
        event_key: sampleEventKeyVal,
        timestamp_seconds: rawMinTs,
        model: rawModel,
        total_tokens: Number(sampleTotTokVal ?? 0),
      };
      identity = resolveConversationTupleIdentity(identityLike, metadataIndex.parentMap, resolveRootUuidFn);
      if (identity.convId === null && reqCnt > 1) {
        // Extremely rare fallback (e.g., Unicode non-ASCII whitespace trimmed by JS but not ASCII SQL TRIM):
        // bail out cleanly to the exact row-by-row JS streaming path.
        return { applied: false };
      }
      env = normalizeEventEnvironment({
        environment_kind: envKindRaw,
        environment_id: envIdRaw,
        environment_label: envLabelRaw,
      });
      convId = identity.convId ?? derivePublicConversationId(identityLike, metadataIndex.parentMap);

      const existingAcc = buckets.get(convId);
      const existingMeta = latestMetaByConvId.get(convId);
      if (!existingAcc || !existingMeta) {
        acc = {
          conversationId: convId,
          rootUuid: identity.rootUuid,
          sourceKind: identity.sourceKind,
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
          accountEmail: accountMeta.email,
          accountConfidence: accountMeta.confidence ?? 'unknown',
        };
        latestMeta = {
          lastEmailTs: accountMeta.email ? accountMeta.ts : Number.NEGATIVE_INFINITY,
          lastEnvTs: env.label ? groupMaxTs : Number.NEGATIVE_INFINITY,
        };
        buckets.set(convId, acc);
        latestMetaByConvId.set(convId, latestMeta);
      } else {
        acc = existingAcc;
        latestMeta = existingMeta;
        if (!acc.rootUuid && identity.rootUuid) acc.rootUuid = identity.rootUuid;
        if (groupFirstTs > 0 && (acc.firstTs <= 0 || groupFirstTs < acc.firstTs)) {
          acc.firstTs = groupFirstTs;
        }
        if (groupMaxTs > acc.lastTs) {
          acc.lastTs = groupMaxTs;
        }
        if (accountMeta.email && (!acc.accountEmail || accountMeta.ts > latestMeta.lastEmailTs)) {
          acc.accountEmail = accountMeta.email;
          if (accountMeta.confidence) acc.accountConfidence = accountMeta.confidence;
          latestMeta.lastEmailTs = accountMeta.ts;
        }
        if (env.label && (!acc.envLabel || groupMaxTs > latestMeta.lastEnvTs)) {
          acc.envLabel = env.label;
          latestMeta.lastEnvTs = groupMaxTs;
        }
      }

      if (identity.isSubagent && identity.localUuid) {
        acc.subagentUuids.add(identity.localUuid);
      }

      if (identity.convId === null) {
        prevTupleValid = false;
        scopeHasAnonymousRows = true;
        const sampleKey = typeof sampleEventKeyVal === 'string' ? sampleEventKeyVal : '';
        recordCachedAnonymousEventKey(anonEventKeysByConvId, anonKeyState, convId, sampleKey);
      } else {
        prevTupleValid = true;
        prevT0 = t0;
        prevT1 = t1;
        prevT2 = t2;
        prevT3 = t3;
        prevT4 = t4;
        prevT5 = t5;
        prevIdentity = identity;
        prevEnv = env;
        prevAcc = acc;
        prevLatestMeta = latestMeta;

        const existingMap = tupleSetsByConvId.get(identity.convId);
        if (existingMap !== null) {
          const tupleKey = `${t0}\0${t1}\0${t2}\0${t3}\0${t4}\0${t5}`;
          let map = existingMap;
          if (!map) {
            map = new Map<string, ConversationRawTuple>();
            tupleSetsByConvId.set(identity.convId, map);
          }
          if (!map.has(tupleKey)) {
            if (map.size >= MAX_CACHED_CONV_TUPLES_PER_CONV) {
              tupleSetsByConvId.set(identity.convId, null);
            } else {
              map.set(tupleKey, [t0, t1, t2, t3, t4, t5]);
            }
          }
        }
      }
    }

    acc.requestCount += reqCnt;
    acc.inputTokens += Number((arr ? arr[C.in_tok] : obj!.in_tok) ?? 0);
    acc.outputTokens += Number((arr ? arr[C.out_tok] : obj!.out_tok) ?? 0);
    acc.cachedTokens += Number((arr ? arr[C.ca_tok] : obj!.ca_tok) ?? 0);
    acc.cacheWriteTokens += Number((arr ? arr[C.cw_tok] : obj!.cw_tok) ?? 0);
    const totTok = Number((arr ? arr[C.tot_tok] : obj!.tot_tok) ?? 0);
    acc.totalTokens += totTok;
    acc.pricedCount += Number((arr ? arr[C.priced_cnt] : obj!.priced_cnt) ?? 0);
    acc.unpricedCount += Number((arr ? arr[C.unpriced_cnt] : obj!.unpriced_cnt) ?? 0);
    acc.usdSum += Number((arr ? arr[C.sum_usd] : obj!.sum_usd) ?? 0);
    acc.tpsOutputSum += Number((arr ? arr[C.spd_out] : obj!.spd_out) ?? 0);
    acc.tpsDurationSum += Number((arr ? arr[C.spd_dur] : obj!.spd_dur) ?? 0);

    const turnIndicesVal = arr ? arr[C.turn_indices] : obj!.turn_indices;
    const turnIndicesRaw = typeof turnIndicesVal === 'string' ? turnIndicesVal : '';
    if (turnIndicesRaw) {
      const parts = turnIndicesRaw.split(',');
      for (const part of parts) {
        const turnIdx = Number(part);
        if (!Number.isSafeInteger(turnIdx) || turnIdx < 0) continue;
        if (!identity.isSubagent) {
          acc.parentTurnIndices.add(turnIdx);
        } else {
          acc.fallbackTurnKeys.add(`${identity.localUuid ?? 'sub'}:${turnIdx}`);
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
