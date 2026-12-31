import type { DatabaseSync } from 'node:sqlite';
import type {
  AvailableAccountUsageOption,
  CustomDateRange,
  DailyTokenUsage,
  TokenUsagePeriod,
} from '../usage-types.js';
import { normalizeEventEnvironment } from '../usage-types.js';
import type { LocalDateParts } from '../usage-summary-builder.js';
import { WeightedSpeedTracker } from '../usage-speed.js';
import type { ThinkingEffortLevel } from '../model-identity.js';
import type { AggHourlyBucketEntry, AggModelBucket, EnvAggregateCounters } from './aggregate-env-pricing.js';
import { hasLegacyEmailOnlyIndexRows } from './aggregate-index-query.js';
import { hasRateProfilesTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';
import { resolveActiveEventsSource } from './ledger-schema-v3.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';

export interface StandardSqlPushdownContext {
  db: DatabaseSync;
  revision: number;
  rateRevision: number;
  selectedAccountId: string;
  selectedEnvId: string;
  selectedIsEmailForm: boolean;
  targetEmail: string;
  liveFileSet: ReadonlySet<string> | null;
  customRange?: CustomDateRange;
  todayStartSeconds: number;
  sevenStartSeconds: number;
  thirtyStartSeconds: number;
  tomorrowStartSeconds: number;
  periods: TokenUsagePeriod[];
  periodEnvCounters: Array<{
    localTokens: number;
    sshTokens: number;
    localRequests: number;
    sshRequests: number;
    localUsd: number;
    sshUsd: number;
  }>;
  models: Array<Map<string, AggModelBucket>>;
  effortModels: Array<Map<string, AggModelBucket>>;
  periodSpeedTrackers: WeightedSpeedTracker[];
  daily: Map<string, DailyTokenUsage>;
  hourly: Map<number, AggHourlyBucketEntry>;
  customDaily: Map<string, DailyTokenUsage> | null;
  customHourly: Map<number, AggHourlyBucketEntry> | null;
  accounts: Map<string, AvailableAccountUsageOption>;
  knownById: ReadonlyMap<string, { id: string; email: string }>;
  knownByEmail: ReadonlyMap<string, { id: string; email: string }>;
  isSharedEmailCached: (emailLower: string) => boolean;
  envStats: Map<string, EnvAggregateCounters>;
  allSshEnvsSeen: Map<string, string>;
  resolveLocalDateParts: (ts: number) => LocalDateParts;
}

export interface StandardSqlPushdownResult {
  applied: boolean;
  unknownCount: number;
  unknownTokens: number;
  unattributedRequests: number;
  unattributedTokens: number;
  minPositiveTs: number;
}

function appendAccountPredicates(
  db: DatabaseSync,
  conds: string[],
  params: Array<string | number>,
  selectedAccountId: string,
  selectedIsEmailForm: boolean,
  targetEmail: string,
): void {
  if (selectedAccountId === 'unattributed') {
    conds.push("ei.account_id='' AND ei.account_email=''");
  } else if (selectedAccountId !== 'all') {
    if (selectedIsEmailForm) {
      conds.push('(ei.account_id=? OR ei.account_email_lower=?)');
      params.push(selectedAccountId, targetEmail || selectedAccountId.toLowerCase());
    } else if (targetEmail && hasLegacyEmailOnlyIndexRows(db, targetEmail)) {
      conds.push("(ei.account_id=? OR (ei.account_id='' AND ei.account_email_lower=?))");
      params.push(selectedAccountId, targetEmail);
    } else {
      conds.push('ei.account_id=?');
      params.push(selectedAccountId);
    }
  }
}

function appendEnvPredicates(conds: string[], params: Array<string | number>, selectedEnvId: string): void {
  if (selectedEnvId === 'local') {
    conds.push("ei.env_kind='local'");
  } else if (selectedEnvId !== 'all') {
    conds.push("ei.env_kind='ssh' AND ei.env_id=?");
    params.push(selectedEnvId);
  }
}

function mergeSqlModelBucket(
  map: Map<string, AggModelBucket>,
  bucketKey: string,
  model: string,
  thinkingEffort: ThinkingEffortLevel | undefined,
  reqCnt: number,
  inTok: number,
  outTok: number,
  caTok: number,
  cwTok: number,
  totTok: number,
  sumUsd: number,
  unpricedTok: number,
  spdOut: number,
  spdDur: number,
  spdCnt: number,
): void {
  let bucket = map.get(bucketKey);
  if (!bucket) {
    bucket = {
      model,
      ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      request_count: 0,
      estimated_usd: 0,
      unpriced_tokens: 0,
      speedTracker: new WeightedSpeedTracker(),
    };
    map.set(bucketKey, bucket);
  }
  bucket.input_tokens += inTok;
  bucket.output_tokens += outTok;
  bucket.cached_tokens += caTok;
  bucket.cache_write_tokens += cwTok;
  bucket.total_tokens += totTok;
  bucket.request_count += reqCnt;
  bucket.estimated_usd += sumUsd;
  bucket.unpriced_tokens += unpricedTok;
  if (spdCnt > 0 && spdDur > 0 && spdOut > 0) {
    bucket.speedTracker.addAggregate(spdOut, spdDur, spdCnt);
  }
}

function addQuarterBucketToDaily(
  map: Map<string, DailyTokenUsage>,
  dateKey: string,
  inTok: number,
  outTok: number,
  caTok: number,
  cwTok: number,
  totTok: number,
  reqCnt: number,
): void {
  let value = map.get(dateKey);
  if (!value) {
    value = {
      date: dateKey,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      request_count: 0,
    };
    map.set(dateKey, value);
  }
  value.input_tokens += inTok;
  value.output_tokens += outTok;
  value.cached_tokens += caTok;
  value.cache_write_tokens = (value.cache_write_tokens ?? 0) + cwTok;
  value.total_tokens += totTok;
  value.request_count += reqCnt;
}

function addQuarterBucketToHourly(
  map: Map<number, AggHourlyBucketEntry>,
  parts: LocalDateParts,
  inTok: number,
  outTok: number,
  caTok: number,
  cwTok: number,
  totTok: number,
  reqCnt: number,
): void {
  let entry = map.get(parts.hourStartSec);
  if (!entry) {
    entry = {
      hourStartSec: parts.hourStartSec,
      baseHourStr: parts.hourStr,
      offsetSuffix: parts.offsetSuffix,
      bucket: {
        hour: parts.hourStr,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 0,
        request_count: 0,
      },
    };
    map.set(parts.hourStartSec, entry);
  }
  entry.bucket.input_tokens += inTok;
  entry.bucket.output_tokens += outTok;
  entry.bucket.cached_tokens += caTok;
  entry.bucket.cache_write_tokens = (entry.bucket.cache_write_tokens ?? 0) + cwTok;
  entry.bucket.total_tokens += totTok;
  entry.bucket.request_count += reqCnt;
}

function buildPeriodMaskSql(hasCustomRange: boolean): string {
  return `((CASE WHEN ei.timestamp <= 0 THEN 1 ELSE 0 END) +
    (CASE WHEN ei.timestamp >= ? AND ei.timestamp < ? THEN 2 ELSE 0 END) +
    (CASE WHEN ei.timestamp >= ? AND ei.timestamp < ? THEN 4 ELSE 0 END) +
    (CASE WHEN ei.timestamp >= ? AND ei.timestamp < ? THEN 8 ELSE 0 END) +
    ${hasCustomRange ? '(CASE WHEN ei.timestamp > 0 AND ei.timestamp >= ? AND ei.timestamp < ? THEN 16 ELSE 0 END)' : '0'})`;
}

function accumulateEnvStat(
  envStats: Map<string, EnvAggregateCounters>,
  evEnv: { kind: 'local' | 'ssh'; id: string; label: string },
  reqCnt: number,
  totTok: number,
  sumUsd: number,
): void {
  const prevEnvStat = envStats.get(evEnv.id) ?? {
    kind: evEnv.kind,
    hostLabel: evEnv.label,
    totalTokens: 0,
    requestCount: 0,
    estimatedUsd: 0,
  };
  if (evEnv.label && (!prevEnvStat.hostLabel || prevEnvStat.hostLabel === evEnv.id)) {
    prevEnvStat.hostLabel = evEnv.label;
  }
  prevEnvStat.totalTokens += totTok;
  prevEnvStat.requestCount += reqCnt;
  prevEnvStat.estimatedUsd += sumUsd;
  envStats.set(evEnv.id, prevEnvStat);
}

function accumulatePeriodGroupRow(
  ctx: Pick<
    StandardSqlPushdownContext,
    'periods' | 'periodEnvCounters' | 'models' | 'effortModels' | 'periodSpeedTrackers'
  >,
  g: Record<string, unknown>,
  isSsh: boolean,
  unknownState: { count: number; tokens: number },
): void {
  const rawModel = String(g.model ?? '');
  const rawEffort = typeof g.thinking_effort === 'string' && g.thinking_effort ? g.thinking_effort : undefined;
  const { resolved: model, effort } = resolveHydratedModelInfo(rawModel, rawEffort);
  const effortBucketKey = effort ? `${model}\0${effort}` : `${model}\0`;
  const mask = Number(g.period_mask ?? 0);
  const isUnkTs = (mask & 1) !== 0;
  const inToday = (mask & 2) !== 0;
  const inSeven = (mask & 4) !== 0;
  const inThirty = (mask & 8) !== 0;
  const inCustom = (mask & 16) !== 0;
  const reqCnt = Number(g.req_cnt ?? 0);
  const inTok = Number(g.in_tok ?? 0);
  const outTok = Number(g.out_tok ?? 0);
  const caTok = Number(g.ca_tok ?? 0);
  const cwTok = Number(g.cw_tok ?? 0);
  const totTok = Number(g.tot_tok ?? 0);
  const sumUsd = Number(g.sum_usd ?? 0);
  const unpricedTok = isUnkTs ? totTok : 0;
  const spdOut = Number(g.spd_out ?? 0);
  const spdDur = Number(g.spd_dur ?? 0);
  const spdCnt = Number(g.spd_cnt ?? 0);

  if (isUnkTs) {
    unknownState.count += reqCnt;
    unknownState.tokens += totTok;
  }

  const periodCount = ctx.periods.length;
  for (let index = 0; index < periodCount; index++) {
    const matchesPeriod =
      index === 3 || (index === 0 ? inToday : index === 1 ? inSeven : index === 2 ? inThirty : inCustom);
    if (!matchesPeriod) continue;
    const result = ctx.periods[index]!;
    result.totals.input_tokens += inTok;
    result.totals.output_tokens += outTok;
    result.totals.cached_tokens += caTok;
    result.totals.cache_write_tokens = (result.totals.cache_write_tokens ?? 0) + cwTok;
    result.totals.total_tokens += totTok;
    result.totals.request_count += reqCnt;
    result.estimated_usd += sumUsd;
    if (spdCnt > 0 && spdDur > 0 && spdOut > 0) {
      ctx.periodSpeedTrackers[index]!.addAggregate(spdOut, spdDur, spdCnt);
    }
    const envBucket = ctx.periodEnvCounters[index]!;
    if (isSsh) {
      envBucket.sshTokens += totTok;
      envBucket.sshRequests += reqCnt;
      envBucket.sshUsd += sumUsd;
    } else {
      envBucket.localTokens += totTok;
      envBucket.localRequests += reqCnt;
      envBucket.localUsd += sumUsd;
    }
    mergeSqlModelBucket(
      ctx.models[index]!,
      model,
      model,
      undefined,
      reqCnt,
      inTok,
      outTok,
      caTok,
      cwTok,
      totTok,
      sumUsd,
      unpricedTok,
      spdOut,
      spdDur,
      spdCnt,
    );
    mergeSqlModelBucket(
      ctx.effortModels[index]!,
      effortBucketKey,
      model,
      effort,
      reqCnt,
      inTok,
      outTok,
      caTok,
      cwTok,
      totTok,
      sumUsd,
      unpricedTok,
      spdOut,
      spdDur,
      spdCnt,
    );
  }
}

/**
 * Standard 4-period (and optional 5th custom-range) SQL pushdown for `aggregateLedger`.
 * Only executes when columnar index is current, rates have been reconciled for the exact
 * `(revision, rateRevision)` pair, and a fast probe confirms zero rows require JS-side
 * pricing/healing or legacy lock fallback.
 */
export function tryRunStandardSqlPushdown(ctx: StandardSqlPushdownContext): StandardSqlPushdownResult {
  const notApplied: StandardSqlPushdownResult = {
    applied: false,
    unknownCount: 0,
    unknownTokens: 0,
    unattributedRequests: 0,
    unattributedTokens: 0,
    minPositiveTs: Infinity,
  };
  const {
    db,
    revision,
    rateRevision,
    selectedAccountId,
    selectedEnvId,
    selectedIsEmailForm,
    targetEmail,
    liveFileSet,
    customRange,
    todayStartSeconds,
    sevenStartSeconds,
    thirtyStartSeconds,
    tomorrowStartSeconds,
    daily,
    hourly,
    customDaily,
    customHourly,
    accounts,
    knownById,
    knownByEmail,
    isSharedEmailCached,
    envStats,
    allSshEnvsSeen,
    resolveLocalDateParts,
  } = ctx;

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
    ratesReconciledForCurrentRev = false;
    ratesCleanForCurrentRev = false;
  }
  if (!ratesReconciledForCurrentRev) {
    return notApplied;
  }

  const src = resolveActiveEventsSource(db);
  const baseConds: string[] = [src.nonSyntheticActiveCond('ei')];
  const baseParams: Array<string | number> = [];
  if (liveFileSet && liveFileSet.size > 0) {
    const liveList = [...liveFileSet];
    baseConds.push(`(ei.source_id<>'' OR ei.db_file NOT IN (${liveList.map(() => '?').join(',')}))`);
    baseParams.push(...liveList);
  }
  const baseWhereSql = baseConds.join(' AND ');

  const accConds = [...baseConds];
  const accParams = [...baseParams];
  appendAccountPredicates(db, accConds, accParams, selectedAccountId, selectedIsEmailForm, targetEmail);
  const accWhereSql = accConds.join(' AND ');

  const scopedConds = [...accConds];
  const scopedParams = [...accParams];
  appendEnvPredicates(scopedConds, scopedParams, selectedEnvId);
  const scopedWhereSql = scopedConds.join(' AND ');

  if (!ratesCleanForCurrentRev) {
    const hasProfiles = hasRateProfilesTable(db);
    const profileJoin = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);

    const accScanHint = src.isV3 && selectedAccountId === 'all' ? ' NOT INDEXED' : '';
    const needsPerRowPricing = db
      .prepare(
        `SELECT 1 AS hit FROM ${src.table} ei${accScanHint}
           LEFT JOIN rate_locks l ON l.event_key=ei.event_key
           ${profileJoin}
           WHERE ${accWhereSql} AND ei.timestamp > 0 AND (
             l.event_key IS NULL OR
             l.usd < 0 OR
             (l.usd = 0 AND ei.total_tokens > 0 AND COALESCE(json_extract(${priceExpr}, '$.provenance.verification'), '') NOT IN ('user', 'confirmed')) OR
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
           )
           LIMIT 1`,
      )
      .get(...accParams);
    if (needsPerRowPricing) {
      return notApplied;
    }
    if (selectedAccountId === 'all' && (!liveFileSet || liveFileSet.size === 0)) {
      try {
        db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_clean_rev',?)").run(expectedRevStamp);
      } catch {
        // Read-only connection: leave rates_clean_rev unset
      }
    }
  }

  const fullScanHint = src.isV3 ? ' NOT INDEXED' : '';
  const scopedScanHint = src.isV3 && selectedAccountId === 'all' && selectedEnvId === 'all' ? ' NOT INDEXED' : '';
  const periodMaskSql = buildPeriodMaskSql(Boolean(customRange));
  const periodBoundParams: Array<string | number> = [
    todayStartSeconds,
    tomorrowStartSeconds,
    sevenStartSeconds,
    tomorrowStartSeconds,
    thirtyStartSeconds,
    tomorrowStartSeconds,
    ...(customRange ? [customRange.startSec, customRange.endExclusiveSec] : []),
  ];

  // 1 & 2. Single-pass `LEFT JOIN rate_locks` rollup using a compact 5-bit `period_mask`:
  // - `accountId === 'all'`: combines discovery + envStats + multi-period model/effort/speed into 1 scan.
  // - `accountId !== 'all'`: runs join-free discovery first, then combines account-scoped envStats + periods into 1 join scan.
  let unattributedRequests = 0;
  let unattributedTokens = 0;
  const unknownState = { count: 0, tokens: 0 };
  const allAccountOption = accounts.get('all')!;
  const mergePeriodIntoDiscovery = selectedAccountId === 'all';

  const discoverySql = mergePeriodIntoDiscovery
    ? `SELECT ei.account_id, ei.account_email, ei.account_email_lower,
              ei.env_kind, ei.env_id, ei.env_label,
              ei.model, ei.thinking_effort,
              ${periodMaskSql} AS period_mask,
              COUNT(*) AS req_cnt,
              TOTAL(ei.input_tokens) AS in_tok,
              TOTAL(ei.output_tokens) AS out_tok,
              TOTAL(ei.cached_tokens) AS ca_tok,
              TOTAL(ei.cache_write_tokens) AS cw_tok,
              TOTAL(ei.total_tokens) AS tot_tok,
              TOTAL(CASE WHEN ei.timestamp > 0 THEN COALESCE(l.usd, 0) ELSE 0 END) AS sum_usd,
              TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.output_tokens ELSE 0 END) AS spd_out,
              TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.streaming_duration_seconds ELSE 0 END) AS spd_dur,
              TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN 1 ELSE 0 END) AS spd_cnt
       FROM ${src.table} ei${fullScanHint}
       LEFT JOIN rate_locks l ON l.event_key=ei.event_key
       WHERE ${baseWhereSql}
       GROUP BY ei.account_id, ei.account_email, ei.account_email_lower, ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort, period_mask`
    : `SELECT ei.account_id, ei.account_email, ei.account_email_lower,
              ei.env_kind, ei.env_id, ei.env_label,
              COUNT(*) AS req_cnt,
              TOTAL(ei.total_tokens) AS tot_tok
       FROM ${src.table} ei${fullScanHint}
       WHERE ${baseWhereSql}
       GROUP BY ei.account_id, ei.account_email, ei.account_email_lower, ei.env_kind, ei.env_id, ei.env_label`;

  const discoveryParams = mergePeriodIntoDiscovery ? [...periodBoundParams, ...baseParams] : baseParams;
  for (const row of db.prepare(discoverySql).all(...discoveryParams) as Array<Record<string, unknown>>) {
    const rawEnvKind = String(row.env_kind ?? 'local');
    const rawEnvId = typeof row.env_id === 'string' ? row.env_id : 'local';
    const rawEnvLabel = typeof row.env_label === 'string' ? row.env_label : '';
    const evEnv = normalizeEventEnvironment({
      environment_kind: rawEnvKind === 'ssh' ? 'ssh' : 'local',
      environment_id: rawEnvId,
      environment_label: rawEnvLabel,
    });
    const reqCnt = Number(row.req_cnt ?? 0);
    const totTok = Number(row.tot_tok ?? 0);

    if (evEnv.kind === 'ssh') {
      const prevLabel = allSshEnvsSeen.get(evEnv.id);
      if (!prevLabel || (prevLabel === evEnv.id && evEnv.label !== evEnv.id)) {
        allSshEnvsSeen.set(evEnv.id, evEnv.label);
      }
    }

    const matchesEnv = selectedEnvId === 'all' || evEnv.id === selectedEnvId;
    const accId = typeof row.account_id === 'string' && row.account_id ? row.account_id : undefined;
    const accEmail = typeof row.account_email === 'string' && row.account_email ? row.account_email : undefined;
    const accEmailLower =
      typeof row.account_email_lower === 'string' && row.account_email_lower
        ? row.account_email_lower
        : accEmail
          ? accEmail.toLowerCase()
          : '';

    if (accId || accEmail) {
      const owner = accId
        ? knownById.get(accId)
        : accEmailLower && !isSharedEmailCached(accEmailLower)
          ? knownByEmail.get(accEmailLower)
          : undefined;
      const id = owner?.id ?? accId ?? accEmail!;
      const account = accounts.get(id) ?? {
        id,
        label: accEmail ?? id,
        email: accEmail,
        type: 'account' as const,
        total_tokens: 0,
        request_count: 0,
      };
      if (matchesEnv) {
        account.total_tokens! += totTok;
        account.request_count! += reqCnt;
      }
      accounts.set(id, account);
    }
    if (matchesEnv) {
      if (!accId && !accEmail) {
        unattributedRequests += reqCnt;
        unattributedTokens += totTok;
      }
      allAccountOption.total_tokens! += totTok;
      allAccountOption.request_count! += reqCnt;
    }

    if (mergePeriodIntoDiscovery) {
      accumulateEnvStat(envStats, evEnv, reqCnt, totTok, Number(row.sum_usd ?? 0));
      if (matchesEnv) {
        accumulatePeriodGroupRow(ctx, row, evEnv.kind === 'ssh', unknownState);
      }
    }
  }

  if (!mergePeriodIntoDiscovery) {
    const accountEnvPeriodSql = `SELECT ei.env_kind, ei.env_id, ei.env_label,
                                        ei.model, ei.thinking_effort,
                                        ${periodMaskSql} AS period_mask,
                                        COUNT(*) AS req_cnt,
                                        TOTAL(ei.input_tokens) AS in_tok,
                                        TOTAL(ei.output_tokens) AS out_tok,
                                        TOTAL(ei.cached_tokens) AS ca_tok,
                                        TOTAL(ei.cache_write_tokens) AS cw_tok,
                                        TOTAL(ei.total_tokens) AS tot_tok,
                                        TOTAL(CASE WHEN ei.timestamp > 0 THEN COALESCE(l.usd, 0) ELSE 0 END) AS sum_usd,
                                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.output_tokens ELSE 0 END) AS spd_out,
                                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.streaming_duration_seconds ELSE 0 END) AS spd_dur,
                                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN 1 ELSE 0 END) AS spd_cnt
                                 FROM ${src.table} ei
                                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                                 WHERE ${accWhereSql}
                                 GROUP BY ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort, period_mask`;
    for (const row of db
      .prepare(accountEnvPeriodSql)
      .all(...periodBoundParams, ...accParams) as Array<Record<string, unknown>>) {
      const evEnv = normalizeEventEnvironment({
        environment_kind: String(row.env_kind ?? 'local') === 'ssh' ? 'ssh' : 'local',
        environment_id: typeof row.env_id === 'string' ? row.env_id : 'local',
        environment_label: typeof row.env_label === 'string' ? row.env_label : '',
      });
      accumulateEnvStat(envStats, evEnv, Number(row.req_cnt ?? 0), Number(row.tot_tok ?? 0), Number(row.sum_usd ?? 0));
      if (selectedEnvId === 'all' || evEnv.id === selectedEnvId) {
        accumulatePeriodGroupRow(ctx, row, evEnv.kind === 'ssh', unknownState);
      }
    }
  }

  const unknownCount = unknownState.count;
  const unknownTokens = unknownState.tokens;

  // 4. Daily & hourly trend quarter-hour rollup
  let minPositiveTs = Infinity;
  const shareQuarterQueryForCustom = Boolean(customRange && customDaily && !customRange.isExactTimestamp);
  const mainUpperBoundSec =
    shareQuarterQueryForCustom && customRange
      ? Math.max(tomorrowStartSeconds, customRange.endExclusiveSec)
      : tomorrowStartSeconds;
  const trendSql = `SELECT CAST(ei.timestamp / 900 AS INTEGER) AS q_bucket,
                             MIN(ei.timestamp) AS min_ts,
                             COUNT(*) AS req_cnt,
                             TOTAL(ei.input_tokens) AS in_tok,
                             TOTAL(ei.output_tokens) AS out_tok,
                             TOTAL(ei.cached_tokens) AS ca_tok,
                             TOTAL(ei.cache_write_tokens) AS cw_tok,
                             TOTAL(ei.total_tokens) AS tot_tok
                      FROM ${src.table} ei${scopedScanHint}
                      WHERE ${scopedWhereSql} AND ei.timestamp > 0 AND ei.timestamp < ?
                      GROUP BY q_bucket`;

  for (const qb of db.prepare(trendSql).all(...scopedParams, mainUpperBoundSec) as Array<Record<string, unknown>>) {
    const tsSample = Number(qb.q_bucket ?? 0) * 900;
    const parts = resolveLocalDateParts(tsSample);
    if (!parts.dateStr) continue;
    const reqCnt = Number(qb.req_cnt ?? 0);
    const inTok = Number(qb.in_tok ?? 0);
    const outTok = Number(qb.out_tok ?? 0);
    const caTok = Number(qb.ca_tok ?? 0);
    const cwTok = Number(qb.cw_tok ?? 0);
    const totTok = Number(qb.tot_tok ?? 0);

    if (tsSample < tomorrowStartSeconds) {
      const minTs = Number(qb.min_ts ?? Infinity);
      if (minTs > 0 && minTs < minPositiveTs) minPositiveTs = minTs;
      addQuarterBucketToDaily(daily, parts.dateStr, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      if (tsSample >= todayStartSeconds) {
        addQuarterBucketToHourly(hourly, parts, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      }
    }
    if (
      shareQuarterQueryForCustom &&
      customRange &&
      customDaily &&
      tsSample >= customRange.startSec &&
      tsSample < customRange.endExclusiveSec
    ) {
      addQuarterBucketToDaily(customDaily, parts.dateStr, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      if (customHourly) {
        addQuarterBucketToHourly(customHourly, parts, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      }
    }
  }

  if (customRange && customDaily && customRange.isExactTimestamp) {
    const exactCustomTrendSql = `SELECT CAST(ei.timestamp / 900 AS INTEGER) AS q_bucket,
                                            COUNT(*) AS req_cnt,
                                            TOTAL(ei.input_tokens) AS in_tok,
                                            TOTAL(ei.output_tokens) AS out_tok,
                                            TOTAL(ei.cached_tokens) AS ca_tok,
                                            TOTAL(ei.cache_write_tokens) AS cw_tok,
                                            TOTAL(ei.total_tokens) AS tot_tok
                                     FROM ${src.table} ei
                                     WHERE ${scopedWhereSql} AND ei.timestamp > 0 AND ei.timestamp >= ? AND ei.timestamp < ?
                                     GROUP BY q_bucket`;
    for (const qb of db
      .prepare(exactCustomTrendSql)
      .all(...scopedParams, customRange.startSec, customRange.endExclusiveSec) as Array<Record<string, unknown>>) {
      const tsSample = Number(qb.q_bucket ?? 0) * 900;
      const parts = resolveLocalDateParts(tsSample);
      if (!parts.dateStr) continue;
      const reqCnt = Number(qb.req_cnt ?? 0);
      const inTok = Number(qb.in_tok ?? 0);
      const outTok = Number(qb.out_tok ?? 0);
      const caTok = Number(qb.ca_tok ?? 0);
      const cwTok = Number(qb.cw_tok ?? 0);
      const totTok = Number(qb.tot_tok ?? 0);
      addQuarterBucketToDaily(customDaily, parts.dateStr, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      if (customHourly) {
        addQuarterBucketToHourly(customHourly, parts, inTok, outTok, caTok, cwTok, totTok, reqCnt);
      }
    }
  }

  return {
    applied: true,
    unknownCount,
    unknownTokens,
    unattributedRequests,
    unattributedTokens,
    minPositiveTs,
  };
}
