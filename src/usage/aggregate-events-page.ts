import type { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
    normalizeEventEnvironment,
    type CustomDateRange,
    type LedgerEvent,
} from '../usage-types.js';
import { getEffectiveModelAliasKeys, getUsageModelDisplayName } from '../model-catalog.js';
import { normalizeModelId } from '../model-identity.js';
import {
    computeEventOutputTps,
    roundOutputTps,
} from '../usage-speed.js';
import {
    DEFAULT_API_PRICES,
    resolveContextTierPricing,
} from '../pricing.js';
import { bt } from '../i18n.js';
import {
    calculateLockedEventUsd,
    createCachedUnitPriceParser,
    isUnpricedZeroSentinel,
    type LedgerSnapshot,
} from './aggregate-env-pricing.js';
import { createModelQueryMatcher, parseModelQueryEffort } from './model-query-matcher.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import { isEmailSharedAcrossMultipleIds } from './aggregate-identity.js';
import {
    normalizePublicConversationIdFilter,
    registerConversationIdFunctions,
} from './conversation-id.js';
import { loadConversationMetadataIndex } from './conversation-metadata.js';
import {
    createLegacyRateLockVerifier,
    hasLegacyEmailOnlyIndexRows,
} from './aggregate-index-query.js';
import {
    buildPinnedRevisionCte,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';
import { resolvePinnedPageContext } from './pinned-snapshot.js';
import {
    V3_EVENTS_SELECT_EVENT_COLS,
    hasSqliteIndex,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';
import {
    buildColumnarModelSearchPredicate,
    buildConvTuplePushdownPredicate,
    collectSinglePassEventPage,
    decodeEventPageCursor,
    encodeEventPageCursor,
    getCachedDistinctModelEffortRows,
    resolveCursorHmacKey,
    resolveNonAnonymousTupleConversationId,
    signEventPageCursor,
    type DistinctModelEffortPair,
} from './aggregate-events-helpers.js';
import {
    buildConversationScopeCacheKey,
    lookupCachedConversationTuples,
    type ConversationRawTuple,
} from './aggregate-conversations-page.js';

export { createModelQueryMatcher };

export function ledgerEventPage(db: DatabaseSync, options: {
    snapshot: LedgerSnapshot;
    period: string;
    query: string;
    offset: number;
    limit: number;
    cursor?: string;
    targetEmail?: string;
    accountId?: string;
    environmentId?: string;
    customRange?: CustomDateRange;
    liveFiles?: string[];
    conversationId?: string;
    summariesDbPath?: string;
    dbCacheKey?: string;
}) {
    const { snapshot } = options;
    const decodedCursor = typeof options.cursor === 'string' && options.cursor.trim().length > 0
        ? decodeEventPageCursor(options.cursor.trim())
        : null;
    const {
        effectiveCustomRange,
        snapshotAccId,
        effectiveAccountId,
        effectiveEnvId,
        start,
        end,
        colSrc,
        canUseAppendOnlyColumnar,
        canUseColumnarIndex,
        hasProfiles,
    } = resolvePinnedPageContext(db, {
        ...options,
        allowAppendOnlyColumnar: !decodedCursor || decodedCursor.k === 'idx',
    });
    const useColumnarIndex = decodedCursor
        ? (decodedCursor.k === 'idx' && canUseColumnarIndex)
        : canUseColumnarIndex;
    const pinnedMaxSeq = useColumnarIndex && canUseAppendOnlyColumnar ? snapshot.revision : null;
    const pinnedCte = useColumnarIndex ? null : buildPinnedRevisionCte(db, snapshot.revision);
    const profileJoin = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);

    const rawQuery = options.query ?? '';
    const { qLower, qCleanNorm, standaloneEffort, explicitEffort } = parseModelQueryEffort(rawQuery);
    const modelMatchesQuery = createModelQueryMatcher(rawQuery);
    const aliasMatchSet = new Set<string>();
    const exactModelEffortPairs: Array<{ modelLower: string; effortLower: string }> = [];
    const exactPairSeen = new Set<string>();
    const requiresExactEffortPairs = Boolean(explicitEffort || standaloneEffort);
    let distinctModelRows: DistinctModelEffortPair[] = [];
    if (qLower) {
        if (!requiresExactEffortPairs) {
            for (const candidate of [...getEffectiveModelAliasKeys(), ...Object.keys(DEFAULT_API_PRICES)]) {
                if (modelMatchesQuery(candidate)) {
                    aliasMatchSet.add(candidate.toLowerCase());
                    aliasMatchSet.add(resolveHydratedModelInfo(candidate).resolved.toLowerCase());
                    const norm = normalizeModelId(candidate);
                    if (norm) aliasMatchSet.add(norm);
                }
            }
            if (modelMatchesQuery('未知模型') || modelMatchesQuery('Unknown Model')) {
                aliasMatchSet.add('未知模型');
                aliasMatchSet.add('unknown model');
            }
        }
        distinctModelRows = getCachedDistinctModelEffortRows(db, {
            dbCacheKey: options.dbCacheKey,
            revision: snapshot.revision,
            useColumnarIndex,
            pinnedMaxSeq,
            colSrc,
            pinnedCte,
        });
        for (const row of distinctModelRows) {
            const rawEff = row.eff;
            if (!modelMatchesQuery(row.m, rawEff || undefined)) continue;
            if (requiresExactEffortPairs) {
                const pairKey = `${row.m.toLowerCase()}\0${rawEff.toLowerCase()}`;
                if (!exactPairSeen.has(pairKey) && exactModelEffortPairs.length < 500) {
                    exactPairSeen.add(pairKey);
                    exactModelEffortPairs.push({ modelLower: row.m.toLowerCase(), effortLower: rawEff.toLowerCase() });
                }
            } else if (aliasMatchSet.size < 500) {
                aliasMatchSet.add(row.m.toLowerCase());
            }
        }
    }
    const aliasMatches = [...aliasMatchSet];
    const likePatterns = ['%' + rawQuery.replace(/[\\%_]/g, '\\$&') + '%'];
    if (!requiresExactEffortPairs && qCleanNorm && qCleanNorm !== qLower) {
        likePatterns.push('%' + qCleanNorm.replace(/[\\%_]/g, '\\$&') + '%');
    }
    const effectiveLiveFiles = [...new Set(
        (options.liveFiles ?? snapshot.liveFiles ?? []).filter(
            (f): f is string => typeof f === 'string' && f.trim().length > 0
        )
    )].sort();
    const effectiveIsEmailForm = effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed' && effectiveAccountId.includes('@');
    const rawEffectiveEmail =
        effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed'
            ? (options.targetEmail?.trim().toLowerCase() || (effectiveIsEmailForm ? effectiveAccountId.toLowerCase() : ''))
            : '';
    // P0-B: When querying the snapshot's own account, trust the identity resolution pinned at snapshot creation;
    // otherwise resolve conflicts strictly against snapshot.revision so newer appends never drift totals or break cursors.
    const canUsePinnedSnapshotEmail = Boolean(
        effectiveAccountId !== 'all' &&
        effectiveAccountId !== 'unattributed' &&
        !effectiveIsEmailForm &&
        effectiveAccountId === snapshotAccId &&
        typeof snapshot.resolvedAccountEmail === 'string' &&
        (!options.targetEmail?.trim() || snapshot.resolvedAccountEmail === '' || snapshot.resolvedAccountEmail === rawEffectiveEmail)
    );
    const effectiveTargetEmail = (() => {
        if (effectiveAccountId === 'all' || effectiveAccountId === 'unattributed') return '';
        if (canUsePinnedSnapshotEmail) return snapshot.resolvedAccountEmail!;
        if (!effectiveIsEmailForm && rawEffectiveEmail) {
            const conflicting = isEmailSharedAcrossMultipleIds(db, rawEffectiveEmail, {
                requestedAccountId: effectiveAccountId,
                useIndex: useColumnarIndex,
                maxRevision: useColumnarIndex ? (pinnedMaxSeq ?? undefined) : snapshot.revision,
                knownAccounts: snapshot.pinnedKnownAccounts,
                pinnedQuotaIdentityPairs: snapshot.pinnedQuotaIdentityPairs,
            });
            if (conflicting) return '';
        }
        return rawEffectiveEmail;
    })();
    const effectiveConversationId = normalizePublicConversationIdFilter(options.conversationId);
    const hasInvalidConversationId = typeof options.conversationId === 'string' && options.conversationId.trim().length > 0 && !effectiveConversationId;
    const convMetadataIndex = effectiveConversationId
        ? loadConversationMetadataIndex(options.summariesDbPath)
        : undefined;
    const convParentMap = convMetadataIndex?.parentMap;
    if (effectiveConversationId) {
        registerConversationIdFunctions(db, convParentMap);
    }
    const filterDigest = createHash('sha256')
        .update(JSON.stringify([
            snapshot.snapshotId ?? '',
            snapshot.revision,
            snapshot.rateRevision,
            options.period,
            options.period === 'custom'
                ? [effectiveCustomRange?.startSec ?? 0, effectiveCustomRange?.endExclusiveSec ?? 0]
                : (options.period === 'all' ? null : [start.getTime(), end.getTime()]),
            rawQuery,
            effectiveAccountId,
            effectiveTargetEmail,
            effectiveEnvId,
            effectiveLiveFiles,
            effectiveConversationId ?? (hasInvalidConversationId ? '__invalid__' : ''),
        ]))
        .digest('hex')
        .slice(0, 24);
    const cursorHmacKey = resolveCursorHmacKey(db);
    if (decodedCursor) {
        if (decodedCursor.f !== filterDigest) {
            throw Error(bt('usage.err.snapshot_expired'));
        }
        const expectedSig = signEventPageCursor(cursorHmacKey, {
            k: decodedCursor.k,
            ts: decodedCursor.ts,
            seq: decodedCursor.seq,
            key: decodedCursor.key,
            total: decodedCursor.total,
            f: decodedCursor.f,
        });
        const actualBuf = Buffer.from(decodedCursor.sig, 'utf8');
        const expectedBuf = Buffer.from(expectedSig, 'utf8');
        if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
            throw Error(bt('usage.err.snapshot_expired'));
        }
    }
    const reusableCursorTotal = decodedCursor ? decodedCursor.total : null;

    let total: number;
    let rawPageRows: Array<Record<string, unknown>>;
    let nextCursor: string | null = null;
    let hasMore = false;

    if (useColumnarIndex) {
        const modelPred = buildColumnarModelSearchPredicate({
            distinctModelRows,
            rawQuery,
            qLower,
            qCleanNorm,
            requiresExactEffortPairs,
            modelMatchesQuery,
            aliasMatchSet,
            exactModelEffortPairs,
            likePatterns,
        });
        const conditions = [colSrc.nonSyntheticActiveCond('ei'), modelPred.clause];
        const params: Array<string | number> = [...modelPred.clauseParams];
        if (pinnedMaxSeq !== null) {
            conditions.push('ei.updated_seq <= ?');
            params.push(pinnedMaxSeq);
        }
        if (effectiveLiveFiles.length > 0) {
            conditions.push(`(ei.source_id<>'' OR ei.db_file NOT IN (${effectiveLiveFiles.map(() => '?').join(',')}))`);
            params.push(...effectiveLiveFiles);
        }
        let periodEndExclusiveSec: number | null = null;
        let periodEndCondIdx = -1;
        let periodEndParamIdx = -1;
        if (options.period === 'custom' && effectiveCustomRange) {
            conditions.push('ei.timestamp>0 AND ei.timestamp>=?');
            params.push(effectiveCustomRange.startSec);
            periodEndExclusiveSec = effectiveCustomRange.endExclusiveSec;
            periodEndCondIdx = conditions.length;
            periodEndParamIdx = params.length;
            conditions.push('ei.timestamp<?');
            params.push(effectiveCustomRange.endExclusiveSec);
        } else if (options.period !== 'all') {
            conditions.push('ei.timestamp>=?');
            params.push(start.getTime() / 1000);
            periodEndExclusiveSec = end.getTime() / 1000;
            periodEndCondIdx = conditions.length;
            periodEndParamIdx = params.length;
            conditions.push('ei.timestamp<?');
            params.push(periodEndExclusiveSec);
        }
        if (effectiveAccountId === 'unattributed') {
            conditions.push("ei.account_id='' AND ei.account_email=''");
        } else if (effectiveAccountId !== 'all') {
            if (effectiveIsEmailForm) {
                conditions.push('(ei.account_id=? OR ei.account_email_lower=?)');
                params.push(effectiveAccountId, effectiveTargetEmail || effectiveAccountId.toLowerCase());
            } else if (effectiveTargetEmail && hasLegacyEmailOnlyIndexRows(db, effectiveTargetEmail, pinnedMaxSeq)) {
                conditions.push("(ei.account_id=? OR (ei.account_id='' AND ei.account_email_lower=?))");
                params.push(effectiveAccountId, effectiveTargetEmail);
            } else {
                conditions.push('ei.account_id=?');
                params.push(effectiveAccountId);
            }
        }
        if (effectiveEnvId === 'local') {
            conditions.push("ei.env_kind='local'");
        } else if (effectiveEnvId !== 'all') {
            conditions.push("ei.env_kind='ssh' AND ei.env_id=?");
            params.push(effectiveEnvId);
        }
        let usedSqlConvTuplePushdown = false;
        if (hasInvalidConversationId) {
            conditions.push('1=0');
        } else if (effectiveConversationId) {
            if (colSrc.isV3) {
                const scopeCacheKey = buildConversationScopeCacheKey({
                    snapshot,
                    period: options.period,
                    effectiveCustomRange,
                    effectiveAccountId,
                    effectiveTargetEmail,
                    effectiveEnvId,
                    effectiveLiveFiles,
                });
                const cachedLookup = convMetadataIndex
                    ? lookupCachedConversationTuples(
                        db,
                        options.dbCacheKey,
                        scopeCacheKey,
                        convMetadataIndex,
                        effectiveConversationId,
                    )
                    : ({ hit: false } as const);
                let matchedTuples: readonly ConversationRawTuple[] | null = null;
                let matchedAnonEventKeys: readonly string[] | null = null;
                if (cachedLookup.hit) {
                    if (cachedLookup.tuples !== null) {
                        matchedTuples = cachedLookup.tuples;
                    } else if (cachedLookup.anonEventKeys && cachedLookup.anonEventKeys.length > 0) {
                        matchedAnonEventKeys = cachedLookup.anonEventKeys;
                    }
                } else {
                    const preConvWhere = conditions.join(' AND ');
                    const collectedTuples: ConversationRawTuple[] = [];
                    const MAX_SQL_CONV_TUPLES = 24;
                    let hasAnonymousTuple = false;
                    let overflowed = false;
                    for (const row of db.prepare(
                        `SELECT DISTINCT ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file
                         FROM events ei
                         WHERE ${preConvWhere}`
                    ).iterate(...params) as Iterable<Record<string, unknown>>) {
                        const resolvedConvId = resolveNonAnonymousTupleConversationId(row, convParentMap);
                        if (resolvedConvId === null) {
                            hasAnonymousTuple = true;
                            continue;
                        }
                        if (resolvedConvId === effectiveConversationId) {
                            if (collectedTuples.length >= MAX_SQL_CONV_TUPLES) {
                                overflowed = true;
                                break;
                            }
                            collectedTuples.push([
                                String(row.env_kind ?? 'local'),
                                String(row.env_id ?? 'local'),
                                String(row.env_label ?? ''),
                                String(row.trajectory_id ?? ''),
                                String(row.source_id ?? ''),
                                String(row.db_file ?? ''),
                            ]);
                        }
                    }
                    if (!overflowed && (collectedTuples.length > 0 || !hasAnonymousTuple)) {
                        matchedTuples = collectedTuples;
                    }
                }
                if (matchedTuples !== null) {
                    usedSqlConvTuplePushdown = true;
                    const tuplePred = buildConvTuplePushdownPredicate(matchedTuples);
                    conditions.push(tuplePred.clause);
                    params.push(...tuplePred.clauseParams);
                } else if (matchedAnonEventKeys !== null) {
                    usedSqlConvTuplePushdown = true;
                    conditions.push(`ei.event_key IN (${matchedAnonEventKeys.map(() => '?').join(',')})`);
                    params.push(...matchedAnonEventKeys);
                }
                if (!usedSqlConvTuplePushdown) {
                    conditions.push('gb_conv_id(ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file, ei.event_key, ei.timestamp, ei.model, ei.total_tokens)=?');
                    params.push(effectiveConversationId);
                }
            } else {
                conditions.push('gb_conv_id_payload(e.payload, ei.event_key)=?');
                params.push(effectiveConversationId);
            }
        }
        const where = conditions.join(' AND ');
        const seqCol = colSrc.seqCol;
        const pageSelectSql = colSrc.isV3
            ? `SELECT ${V3_EVENTS_SELECT_EVENT_COLS('ei')}, ${priceExpr} AS unit_price, l.usd, ei.timestamp AS _cur_ts, ei.${seqCol} AS _cur_seq, ei.event_key AS _cur_key
                 FROM events ei
                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                 ${profileJoin}`
            : `SELECT e.payload, ${priceExpr} AS unit_price, l.usd, ei.timestamp AS _cur_ts, ei.${seqCol} AS _cur_seq, ei.event_key AS _cur_key
                 FROM event_index ei
                 JOIN events e ON e.event_key=ei.event_key
                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                 ${profileJoin}`;
        if (!decodedCursor && reusableCursorTotal === null && effectiveConversationId && !usedSqlConvTuplePushdown) {
            // Single-pass conversation drill-down: avoids running gb_conv_id() full-table scan twice (COUNT + SELECT).
            const iter = db.prepare(
                `${pageSelectSql}
                 WHERE ${where}
                 ORDER BY ei.timestamp DESC, ei.${seqCol} DESC, ei.event_key DESC`
            ).iterate(...params) as Iterable<Record<string, unknown>>;
            const collected = collectSinglePassEventPage(iter, options.offset, options.limit);
            total = collected.total;
            hasMore = collected.hasMore;
            rawPageRows = collected.rows;
        } else {
            total = reusableCursorTotal !== null
                ? reusableCursorTotal
                : Number(
                    (colSrc.isV3 || !effectiveConversationId
                        ? db.prepare(`SELECT COUNT(*) AS count FROM ${colSrc.table} ei WHERE ${where}`).get(...params)
                        : db.prepare(`SELECT COUNT(*) AS count FROM event_index ei JOIN events e ON e.event_key=ei.event_key WHERE ${where}`).get(...params)
                    )?.count ?? 0
                );
            if ((total === 0 || options.offset >= total) && !decodedCursor) {
                hasMore = false;
                rawPageRows = [];
            } else if (decodedCursor) {
                const omitRedundantPeriodUpperBound =
                    periodEndExclusiveSec !== null &&
                    periodEndCondIdx >= 0 &&
                    decodedCursor.ts < periodEndExclusiveSec;
                const cursorBaseWhere = omitRedundantPeriodUpperBound
                    ? conditions.filter((_, idx) => idx !== periodEndCondIdx).join(' AND ')
                    : where;
                const cursorBaseParams = omitRedundantPeriodUpperBound
                    ? params.filter((_, idx) => idx !== periodEndParamIdx)
                    : params;
                const pageWhere = `${cursorBaseWhere} AND (ei.timestamp, ei.${seqCol}, ei.event_key) < (?, ?, ?)`;
                const fetched = db.prepare(
                    `${pageSelectSql}
                     WHERE ${pageWhere}
                     ORDER BY ei.timestamp DESC, ei.${seqCol} DESC, ei.event_key DESC
                     LIMIT ?`
                ).all(...cursorBaseParams, decodedCursor.ts, decodedCursor.seq, decodedCursor.key, options.limit + 1) as Array<Record<string, unknown>>;
                hasMore = fetched.length > options.limit;
                rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
            } else if (
                colSrc.isV3 &&
                modelPred.usedExactIndexableClause &&
                !effectiveConversationId &&
                options.period === 'all' &&
                effectiveAccountId === 'all' &&
                effectiveEnvId === 'all' &&
                pinnedMaxSeq === null &&
                effectiveLiveFiles.length === 0 &&
                hasSqliteIndex(db, 'events_active_model_effort_order')
            ) {
                // PERF-4 late materialization: sort & paginate strictly inside covering index, then PK-hydrate <= limit+1 rows.
                const pageKeys = (
                    db.prepare(
                        `SELECT ei.event_key
                         FROM events ei
                         WHERE ${where}
                         ORDER BY ei.timestamp DESC, ei.${seqCol} DESC, ei.event_key DESC
                         LIMIT ? OFFSET ?`,
                    ).all(...params, options.limit + 1, options.offset) as Array<{ event_key?: unknown }>
                )
                    .map((r) => (typeof r.event_key === 'string' ? r.event_key : ''))
                    .filter(Boolean);
                hasMore = pageKeys.length > options.limit;
                const targetKeys = hasMore ? pageKeys.slice(0, options.limit) : pageKeys;
                rawPageRows = targetKeys.length > 0
                    ? (db.prepare(
                        `${pageSelectSql}
                         WHERE ei.event_key IN (${targetKeys.map(() => '?').join(',')})
                         ORDER BY ei.timestamp DESC, ei.${seqCol} DESC, ei.event_key DESC`,
                    ).all(...targetKeys) as Array<Record<string, unknown>>)
                    : [];
            } else {
                const fetched = db.prepare(
                    `${pageSelectSql}
                     WHERE ${where}
                     ORDER BY ei.timestamp DESC, ei.${seqCol} DESC, ei.event_key DESC
                     LIMIT ? OFFSET ?`
                ).all(...params, options.limit + 1, options.offset) as Array<Record<string, unknown>>;
                hasMore = fetched.length > options.limit;
                rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
            }
        }
        if (hasMore && rawPageRows.length > 0) {
            const last = rawPageRows[rawPageRows.length - 1]!;
            nextCursor = encodeEventPageCursor(cursorHmacKey, {
                k: 'idx',
                ts: Number(last._cur_ts ?? 0),
                seq: Number(last._cur_seq ?? 0),
                key: String(last._cur_key ?? ''),
                total,
                f: filterDigest,
            });
        }
    } else {
        let modelClause = '1=1';
        const modelClauseParams: Array<string | number> = [];
        if (qLower) {
            const likeClauses = likePatterns.map(() => "json_extract(r.payload,'$.model') LIKE ? ESCAPE '\\'").join(' OR ');
            if (requiresExactEffortPairs) {
                if (exactModelEffortPairs.length === 0) {
                    modelClause = '1=0';
                } else {
                    modelClause = `(${exactModelEffortPairs.map(() => "(lower(json_extract(r.payload,'$.model'))=? AND lower(COALESCE(json_extract(r.payload,'$.thinking_effort'),''))=?)").join(' OR ')})`;
                    for (const pair of exactModelEffortPairs) {
                        modelClauseParams.push(pair.modelLower, pair.effortLower);
                    }
                }
            } else {
                const parts = [likeClauses];
                modelClauseParams.push(...likePatterns);
                if (aliasMatches.length > 0) {
                    parts.push(`lower(json_extract(r.payload,'$.model')) IN (${aliasMatches.map(() => '?').join(',')})`);
                    modelClauseParams.push(...aliasMatches);
                }
                modelClause = `(${parts.join(' OR ')})`;
            }
        }
        const hasAnyAliases = Boolean(db.prepare('SELECT 1 AS ok FROM event_aliases LIMIT 1').get()?.ok);
        const hasAliasSequences = hasAnyAliases && Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_alias_sequences'").get());
        const conditions = [
            ...(hasAnyAliases
                ? [
                    hasAliasSequences
                        ? 'NOT EXISTS(SELECT 1 FROM event_aliases a LEFT JOIN event_alias_sequences seq ON seq.legacy_key=a.legacy_key WHERE a.legacy_key=r.event_key AND COALESCE(seq.created_seq,0)<=?)'
                        : 'NOT EXISTS(SELECT 1 FROM event_aliases a WHERE a.legacy_key=r.event_key)',
                ]
                : []),
            "(r.payload NOT LIKE '%recovered_%' OR COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN ('recovered_session.db','recovered_enterprise_session.db'))",
            ...(modelClause === '1=1' ? [] : [modelClause]),
        ];
        const params: Array<string | number> = [
            ...pinnedCte!.cteParams,
            ...(hasAliasSequences ? [snapshot.revision] : []),
            ...modelClauseParams,
        ];
        if (effectiveLiveFiles.length > 0) {
            conditions.push(
                `(NULLIF(COALESCE(json_extract(r.payload,'$.source_id'),''),'') IS NOT NULL OR COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN (${effectiveLiveFiles.map(() => '?').join(',')}))`
            );
            params.push(...effectiveLiveFiles);
        }
        if (options.period === 'custom' && effectiveCustomRange) {
            conditions.push('r.timestamp>0 AND r.timestamp>=? AND r.timestamp<?');
            params.push(effectiveCustomRange.startSec, effectiveCustomRange.endExclusiveSec);
        } else if (options.period !== 'all') {
            conditions.push('r.timestamp>=? AND r.timestamp<?');
            params.push(start.getTime() / 1000, end.getTime() / 1000);
        }
        db.function('gb_norm_trim', { deterministic: true }, (v: unknown) =>
            typeof v === 'string' ? v.trim() : ''
        );
        db.function('gb_norm_lower_trim', { deterministic: true }, (v: unknown) =>
            typeof v === 'string' ? v.trim().toLowerCase() : ''
        );
        if (effectiveAccountId === 'unattributed') {
            conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_id'))=''");
            conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_email'))=''");
        } else if (effectiveAccountId !== 'all') {
            if (effectiveIsEmailForm) {
                conditions.push("(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?)");
                params.push(effectiveAccountId, effectiveTargetEmail || effectiveAccountId.toLowerCase());
            } else if (effectiveTargetEmail) {
                conditions.push("(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR (gb_norm_trim(json_extract(r.payload,'$.account_id'))='' AND gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?))");
                params.push(effectiveAccountId, effectiveTargetEmail);
            } else {
                conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_id'))=?");
                params.push(effectiveAccountId);
            }
        }
        if (effectiveEnvId === 'local') {
            conditions.push("COALESCE(json_extract(r.payload,'$.environment_kind'),'local')='local'");
        } else if (effectiveEnvId !== 'all') {
            conditions.push("json_extract(r.payload,'$.environment_kind')='ssh'");
            conditions.push(
                "COALESCE(NULLIF(TRIM(json_extract(r.payload,'$.environment_id')),''), CASE WHEN NULLIF(TRIM(json_extract(r.payload,'$.environment_label')),'') IS NOT NULL THEN 'ssh:' || TRIM(json_extract(r.payload,'$.environment_label')) ELSE 'ssh' END)=?"
            );
            params.push(effectiveEnvId);
        }
        if (hasInvalidConversationId) {
            conditions.push('1=0');
        } else if (effectiveConversationId) {
            conditions.push('gb_conv_id_payload(r.payload, r.event_key)=?');
            params.push(effectiveConversationId);
        }
        const where = conditions.join(' AND ');
        if (!decodedCursor && reusableCursorTotal === null && effectiveConversationId) {
            // Single-pass pinned conversation drill-down: avoids evaluating pinned CTE + gb_conv_id_payload() twice.
            const iter = db.prepare(
                `${pinnedCte!.cteSql}
                 SELECT r.payload,${priceExpr} AS unit_price,l.usd,r.timestamp AS _cur_ts,r.seq AS _cur_seq,r.event_key AS _cur_key
                 FROM _pinned_revs r
                 LEFT JOIN rate_locks l ON l.event_key=r.event_key
                 ${profileJoin}
                 WHERE ${where}
                 ORDER BY r.timestamp DESC,r.seq DESC,r.event_key DESC`
            ).iterate(...params) as Iterable<Record<string, unknown>>;
            const collected = collectSinglePassEventPage(iter, options.offset, options.limit);
            total = collected.total;
            hasMore = collected.hasMore;
            rawPageRows = collected.rows;
        } else {
            total = reusableCursorTotal !== null
                ? reusableCursorTotal
                : Number(db.prepare(`${pinnedCte!.cteSql} SELECT COUNT(*) AS count FROM _pinned_revs r WHERE ${where}`).get(...params)?.count ?? 0);
            if (total === 0 && !decodedCursor) {
                hasMore = false;
                rawPageRows = [];
            } else if (decodedCursor) {
                const pageWhere = `${where} AND (r.timestamp, r.seq, r.event_key) < (?, ?, ?)`;
                const fetched = db.prepare(
                    `${pinnedCte!.cteSql}
                     SELECT r.payload,${priceExpr} AS unit_price,l.usd,r.timestamp AS _cur_ts,r.seq AS _cur_seq,r.event_key AS _cur_key
                     FROM _pinned_revs r
                     LEFT JOIN rate_locks l ON l.event_key=r.event_key
                     ${profileJoin}
                     WHERE ${pageWhere}
                     ORDER BY r.timestamp DESC,r.seq DESC,r.event_key DESC
                     LIMIT ?`
                ).all(...params, decodedCursor.ts, decodedCursor.seq, decodedCursor.key, options.limit + 1) as Array<Record<string, unknown>>;
                hasMore = fetched.length > options.limit;
                rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
            } else {
                const fetched = db.prepare(
                    `${pinnedCte!.cteSql}
                     SELECT r.payload,${priceExpr} AS unit_price,l.usd,r.timestamp AS _cur_ts,r.seq AS _cur_seq,r.event_key AS _cur_key
                     FROM _pinned_revs r
                     LEFT JOIN rate_locks l ON l.event_key=r.event_key
                     ${profileJoin}
                     WHERE ${where}
                     ORDER BY r.timestamp DESC,r.seq DESC,r.event_key DESC
                     LIMIT ? OFFSET ?`
                ).all(...params, options.limit + 1, options.offset) as Array<Record<string, unknown>>;
                hasMore = fetched.length > options.limit;
                rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
            }
        }
        if (hasMore && rawPageRows.length > 0) {
            const last = rawPageRows[rawPageRows.length - 1]!;
            nextCursor = encodeEventPageCursor(cursorHmacKey, {
                k: 'rev',
                ts: Number(last._cur_ts ?? 0),
                seq: Number(last._cur_seq ?? 0),
                key: String(last._cur_key ?? ''),
                total,
                f: filterDigest,
            });
        }
    }
    const selectLegacyLock = selectRateLockByKeyStmt(db, hasProfiles);
    const parseUnitPriceCached = createCachedUnitPriceParser(256);
    const legacyLockVerifier = createLegacyRateLockVerifier(db);
    const rows = rawPageRows.map(row => {
        const event = typeof row.payload === 'string'
            ? (JSON.parse(row.payload) as LedgerEvent)
            : v3RowToLedgerEvent(row);
        const { resolved: resolvedModel, effort: thinkingEffort } = resolveHydratedModelInfo(
            event.model,
            event.thinking_effort,
        );
        event.model = resolvedModel;
        let price = row.unit_price ? parseUnitPriceCached(String(row.unit_price)) : null;
        let existingUsd = row.usd !== null && row.usd !== undefined && Number.isFinite(Number(row.usd)) ? Number(row.usd) : null;
        if (!price && event.legacy_event_key && legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event)) {
            const leg = selectLegacyLock.get(event.legacy_event_key) as { unit_price?: string; usd?: number } | undefined;
            if (leg?.unit_price) {
                price = parseUnitPriceCached(String(leg.unit_price));
                if (existingUsd === null && leg.usd !== null && leg.usd !== undefined && Number.isFinite(Number(leg.usd))) {
                    existingUsd = Number(leg.usd);
                }
            }
        }
        const cw = event.cache_write_tokens ?? 0;
        const lockedMissingCw = Boolean(
            price &&
            cw > 0 &&
            (() => {
                const eff = resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw);
                return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
            })()
        );
        const cost = event.timestamp_seconds > 0
            ? (!event.source_id && existingUsd !== null && price && !isUnpricedZeroSentinel(price) && !lockedMissingCw
                ? existingUsd
                : calculateLockedEventUsd(event, price))
            : null;
        const env = normalizeEventEnvironment(event);
        const outputTpsRaw = computeEventOutputTps(event);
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
        } = event;
        const displayName = getUsageModelDisplayName(resolvedModel);
        return {
            ...publicEvent,
            ...(displayName ? { displayName } : {}),
            ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
            ...(outputTps !== null ? { output_tps: outputTps } : {}),
            environment_kind: env.kind,
            environment_id: env.id,
            environment_label: env.label,
            account_email: event.account_email ?? null,
            account_confidence: event.account_confidence ?? 'unknown',
            estimated_usd: cost,
            priced: cost !== null,
        };
    });
    return {
        rows,
        total,
        offset: options.offset,
        limit: options.limit,
        next_cursor: nextCursor,
        has_more: hasMore,
    };
}
