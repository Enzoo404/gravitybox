import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-types.js';
import {
    isCompatibleLegacyEventMatch,
} from './aggregate-identity.js';
import {
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
} from './ledger-storage.js';
import {
    V3_EVENTS_SELECT_EVENT_COLS,
    hasV3EventsTable,
    resolveActiveEventsSource,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';

export const EVENT_INDEX_SCHEMA_VERSION = '2';

export interface EventIndexFilter {
    accountId?: string;
    accountEmail?: string;
    environmentId?: string;
}

/**
 * P1-03: 亚毫秒探查 `event_index` 中是否存在指定邮箱的无 `account_id` 历史行。
 * 当不存在时，账号筛选可直接下推纯 `account_id = ?`，避免 `OR` 导致 SQLite 放弃 `event_index_synth_acc_time` 复合索引。
 */
export function hasLegacyEmailOnlyIndexRows(
    conn: DatabaseSync,
    emailLower: string,
    maxUpdatedSeq?: number | null,
): boolean {
    const clean = typeof emailLower === 'string' ? emailLower.trim().toLowerCase() : '';
    if (!clean) return false;
    try {
        const src = resolveActiveEventsSource(conn);
        const hasSeqCap =
            src.isV3 &&
            typeof maxUpdatedSeq === 'number' &&
            Number.isSafeInteger(maxUpdatedSeq) &&
            maxUpdatedSeq >= 0;
        const seqCond = hasSeqCap ? ' AND updated_seq <= ?' : '';
        const stmt = conn.prepare(
            `SELECT 1 AS ok FROM ${src.table} WHERE ${src.nonSyntheticActiveCond()}${seqCond} AND account_id = '' AND account_email_lower = ? LIMIT 1`
        );
        return Boolean((hasSeqCap ? stmt.get(maxUpdatedSeq, clean) : stmt.get(clean))?.ok);
    } catch {
        return true;
    }
}

export function buildEventIndexFilterWhere(
    filter: EventIndexFilter,
    aliasPrefix = '',
    conn?: DatabaseSync,
): { clauses: string[]; params: Array<string | number> } {
    const p = aliasPrefix ? `${aliasPrefix}.` : '';
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const accId = (filter.accountId ?? 'all').trim() || 'all';
    const accEmail = (filter.accountEmail ?? '').trim().toLowerCase();
    if (accId === 'unattributed') {
        clauses.push(`${p}account_id = '' AND ${p}account_email_lower = ''`);
    } else if (accId !== 'all' || accEmail) {
        const isEmailFormId = accId !== 'all' && accId.includes('@');
        const targetEmail = accEmail || (isEmailFormId ? accId.toLowerCase() : '');
        if (accId !== 'all' && targetEmail) {
            if (isEmailFormId) {
                clauses.push(`(${p}account_id = ? OR ${p}account_email_lower = ?)`);
                params.push(accId, targetEmail);
            } else if (conn && !hasLegacyEmailOnlyIndexRows(conn, targetEmail)) {
                // P1-03: No email-only legacy rows exist for this email; keep pure composite index predicate.
                clauses.push(`${p}account_id = ?`);
                params.push(accId);
            } else {
                // D02: Explicit non-empty account_id takes precedence; email only backfills legacy rows with empty account_id
                clauses.push(`(${p}account_id = ? OR (${p}account_id = '' AND ${p}account_email_lower = ?))`);
                params.push(accId, targetEmail);
            }
        } else if (targetEmail) {
            clauses.push(`${p}account_email_lower = ?`);
            params.push(targetEmail);
        } else if (accId !== 'all') {
            clauses.push(`${p}account_id = ?`);
            params.push(accId);
        }
    }
    const envId = (filter.environmentId ?? 'all').trim() || 'all';
    if (envId === 'local') {
        clauses.push(`${p}env_kind = 'local'`);
    } else if (envId === 'ssh') {
        clauses.push(`${p}env_kind = 'ssh'`);
    } else if (envId !== 'all') {
        clauses.push(`${p}env_id = ?`);
        params.push(envId);
    }
    return { clauses, params };
}

export function buildColumnarLedgerRangeWhere(options: {
    db: DatabaseSync;
    nonSyntheticActiveCond: string;
    startSec: number;
    endExclusiveSec: number;
    selectedEnvId: string;
    selectedAccountId: string;
    selectedIsEmailForm: boolean;
    targetEmail: string;
    liveFileSet?: ReadonlySet<string> | null;
}): { conds: string[]; params: Array<string | number>; whereSql: string } {
    const conds = [options.nonSyntheticActiveCond, 'ei.timestamp>=?', 'ei.timestamp<?'];
    const params: Array<string | number> = [Math.max(1, options.startSec), options.endExclusiveSec];
    if (options.liveFileSet && options.liveFileSet.size > 0) {
        const liveList = [...options.liveFileSet];
        conds.push(`(ei.source_id<>'' OR ei.db_file NOT IN (${liveList.map(() => '?').join(',')}))`);
        params.push(...liveList);
    }
    if (options.selectedEnvId === 'local') {
        conds.push("ei.env_kind='local'");
    } else if (options.selectedEnvId !== 'all') {
        conds.push("ei.env_kind='ssh' AND ei.env_id=?");
        params.push(options.selectedEnvId);
    }
    if (options.selectedAccountId === 'unattributed') {
        conds.push("ei.account_id='' AND ei.account_email=''");
    } else if (options.selectedAccountId !== 'all') {
        if (options.selectedIsEmailForm) {
            conds.push('(ei.account_id=? OR ei.account_email_lower=?)');
            params.push(options.selectedAccountId, options.targetEmail || options.selectedAccountId.toLowerCase());
        } else if (options.targetEmail && hasLegacyEmailOnlyIndexRows(options.db, options.targetEmail)) {
            conds.push("(ei.account_id=? OR (ei.account_id='' AND ei.account_email_lower=?))");
            params.push(options.selectedAccountId, options.targetEmail);
        } else {
            conds.push('ei.account_id=?');
            params.push(options.selectedAccountId);
        }
    }
    return { conds, params, whereSql: conds.join(' AND ') };
}

const PURE_SQL_ASCII_WS = "' ' || char(9) || char(10) || char(13)";
const PURE_SQL_UUID_DB_GLOB =
    "'[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].[dp]b'";

/**
 * Pure-SQL session grouping key matching `resolveCanonicalSessionGroupKey` in `aggregate-identity.ts`
 * without invoking a per-row JavaScript UDF across 100k+ SQLite sort rows.
 * Single-pass CASE avoids re-evaluating `GLOB` / `trim` / `lower` twice per row.
 */
function buildPureSqlSessionGroupOrderExpr(alias: string): string {
    const p = `${alias}.`;
    const tidNorm = `lower(trim(${p}trajectory_id, ${PURE_SQL_ASCII_WS}))`;
    const dbNorm = `lower(trim(${p}db_file, ${PURE_SQL_ASCII_WS}))`;
    const srcNorm = `trim(${p}source_id, ${PURE_SQL_ASCII_WS})`;
    const envIdNorm = `trim(${p}env_id, ${PURE_SQL_ASCII_WS})`;
    const envLabelNorm = `trim(${p}env_label, ${PURE_SQL_ASCII_WS})`;
    const envPrefixExpr = `(CASE
        WHEN ${p}env_kind = 'ssh' OR ${envIdNorm} LIKE 'ssh:%' THEN
            'ssh:' || COALESCE(NULLIF(${envIdNorm}, ''), CASE WHEN ${envLabelNorm} <> '' THEN 'ssh:' || ${envLabelNorm} ELSE 'ssh' END)
        ELSE 'local'
    END) || char(31)`;
    return `CASE
        WHEN ${tidNorm} <> '' THEN ${envPrefixExpr} || 'traj:' || ${tidNorm}
        WHEN ${dbNorm} = 'token_usage_archive.db' THEN ''
        WHEN ${dbNorm} GLOB ${PURE_SQL_UUID_DB_GLOB} THEN ${envPrefixExpr} || 'local:' || substr(${dbNorm}, 1, 36)
        WHEN ${srcNorm} <> '' THEN ${envPrefixExpr} || 'src:' || ${srcNorm}
        ELSE ''
    END`;
}

export type InsightProjectionMode = 'full' | 'insights' | 'annual';

export interface InsightSelectColumnMap {
    readonly colNames: readonly string[];
    readonly event_key: number;
    readonly timestamp: number;
    readonly account_id: number;
    readonly account_email_lower: number;
    readonly account_confidence: number;
    readonly env_kind: number;
    readonly env_id: number;
    readonly env_label: number;
    readonly model: number;
    readonly thinking_effort: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cached_tokens: number;
    readonly cache_write_tokens: number;
    readonly total_tokens: number;
    readonly streaming_duration_seconds: number;
    readonly ttft_seconds: number;
    readonly source_id: number;
    readonly db_file: number;
    readonly legacy_event_key: number;
    readonly trajectory_id: number;
    readonly generation_index: number;
    readonly execution: number;
    readonly account_type: number;
    readonly timestamp_kind: number;
    readonly turn_index: number;
    readonly turn_active_seconds: number;
    readonly turn_tool_calls: number;
    readonly lock_usd: number;
    readonly lock_unit_price: number;
    readonly session_group_key: number;
}

/**
 * Fixed column index map for default `projectionMode: 'full'` array-mode streaming (`stmt.setReturnArrays(true)`).
 */
export const INSIGHT_SELECT_COL = {
    event_key: 0,
    timestamp: 1,
    account_id: 2,
    account_email_lower: 3,
    account_confidence: 4,
    env_kind: 5,
    env_id: 6,
    env_label: 7,
    model: 8,
    thinking_effort: 9,
    input_tokens: 10,
    output_tokens: 11,
    cached_tokens: 12,
    cache_write_tokens: 13,
    total_tokens: 14,
    streaming_duration_seconds: 15,
    ttft_seconds: 16,
    source_id: 17,
    db_file: 18,
    legacy_event_key: 19,
    trajectory_id: 20,
    generation_index: 21,
    execution: 22,
    account_type: 23,
    timestamp_kind: 24,
    turn_index: 25,
    turn_active_seconds: 26,
    turn_tool_calls: 27,
    lock_usd: 28,
    lock_unit_price: 29,
} as const;

function hasAnyV3LegacyEventKey(conn: DatabaseSync): boolean {
    try {
        // Range seek on `events_legacy_key` index (`''` is the minimum non-NULL TEXT value)
        return Boolean(
            conn
                .prepare("SELECT 1 AS ok FROM events WHERE legacy_event_key > '' AND is_superseded = 0 AND is_synthetic = 0 LIMIT 1")
                .get()?.ok,
        );
    } catch {
        return true;
    }
}

export function buildInsightEventIndexSelectQuery(options: {
    hasRateLocks: boolean;
    startSec?: number | null;
    endExclusiveSec?: number | null;
    filter?: EventIndexFilter;
    orderBySessionGroup?: boolean;
    preloadRateProfiles?: boolean;
    projectionMode?: InsightProjectionMode;
    includeTimestampKind?: boolean;
    includeLegacyLockCols?: boolean;
    conn?: DatabaseSync;
}): { sql: string; params: Array<string | number>; columns: InsightSelectColumnMap } {
    const src = options.conn ? resolveActiveEventsSource(options.conn) : {
        isV3: false,
        table: 'event_index' as const,
        activeCond: () => '1 = 1',
        nonSyntheticActiveCond: (alias = '') => `${alias ? `${alias}.` : ''}is_synthetic = 0`,
        seqCol: 'last_seq' as const,
    };
    const projectionMode: InsightProjectionMode = options.projectionMode ?? 'full';
    const baseWhereParts = [src.nonSyntheticActiveCond('ei')];
    const baseParams: Array<string | number> = [];
    if (typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0) {
        baseWhereParts.push('ei.timestamp >= ?');
        baseParams.push(Math.floor(options.startSec));
    }
    if (typeof options.endExclusiveSec === 'number' && Number.isFinite(options.endExclusiveSec) && options.endExclusiveSec > 0) {
        baseWhereParts.push('ei.timestamp < ?');
        baseParams.push(Math.floor(options.endExclusiveSec));
    }
    let hasTrajectoryIdCol = true;
    let hasGenerationIndexCol = true;
    let hasExecutionCol = true;
    let hasAccountTypeCol = true;
    let hasTimestampKindCol = true;
    let hasTurnIndexCol = true;
    let hasTurnActiveCol = true;
    let hasTurnToolCallsCol = true;
    if (options.conn && !src.isV3) {
        try {
            const colNames = new Set(
                (options.conn.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>)
                    .map(c => String(c.name ?? ''))
            );
            hasTrajectoryIdCol = colNames.has('trajectory_id');
            hasGenerationIndexCol = colNames.has('generation_index');
            hasExecutionCol = colNames.has('execution');
            hasAccountTypeCol = colNames.has('account_type');
            hasTimestampKindCol = colNames.has('timestamp_kind');
            hasTurnIndexCol = colNames.has('turn_index');
            hasTurnActiveCol = colNames.has('turn_active_seconds');
            hasTurnToolCallsCol = colNames.has('turn_tool_calls');
        } catch {
            hasTrajectoryIdCol = false;
            hasGenerationIndexCol = false;
            hasExecutionCol = false;
            hasAccountTypeCol = false;
            hasTimestampKindCol = false;
            hasTurnIndexCol = false;
            hasTurnActiveCol = false;
            hasTurnToolCallsCol = false;
        }
    }
    const hasRateProfiles = Boolean(
        options.hasRateLocks &&
        !options.preloadRateProfiles &&
        options.conn &&
        hasRateProfilesTable(options.conn),
    );
    const rateProfileJoin = rateProfilesLeftJoinSql('rl', 'rp', hasRateProfiles);
    const ratePriceExpr = options.preloadRateProfiles
        ? 'rl.unit_price'
        : resolvedRatePriceExpr('rl', 'rp', hasRateProfiles);
    const accConfExpr = src.isV3 ? "COALESCE(NULLIF(ei.account_confidence, ''), 'unknown') AS account_confidence" : 'ei.account_confidence';

    // Determine exact projected columns to keep temporary B-tree sort payloads compact in `insights`/`annual` modes
    // while keeping `projectionMode: 'full'` 100% backward-compatible with `INSIGHT_SELECT_COL`.
    const projectSessionGroupKey = Boolean(projectionMode !== 'full' && options.orderBySessionGroup && hasTrajectoryIdCol);
    const needLegacyLockCols =
        projectionMode === 'full'
            ? true
            : options.includeLegacyLockCols !== undefined
                ? options.includeLegacyLockCols
                : Boolean(options.hasRateLocks && (!src.isV3 || !options.conn || hasAnyV3LegacyEventKey(options.conn)));
    const includeEnvLabel = projectionMode === 'full';
    const includeAccountType = projectionMode !== 'annual';
    const includeTimestampKind =
        projectionMode === 'full'
            ? true
            : projectionMode === 'annual'
                ? false
                : options.includeTimestampKind !== false;
    const includeGenerationIndex = projectionMode !== 'annual';
    const includeSessionRawIdCols = !(projectionMode === 'annual' && projectSessionGroupKey && !needLegacyLockCols);

    const selectItems: Array<{ name: string; expr: string }> = [];
    const addCol = (name: string, expr: string) => {
        selectItems.push({ name, expr });
    };
    if (needLegacyLockCols) addCol('event_key', 'ei.event_key');
    addCol('timestamp', 'ei.timestamp');
    addCol('account_id', 'ei.account_id');
    addCol('account_email_lower', 'ei.account_email_lower');
    if (needLegacyLockCols) addCol('account_confidence', accConfExpr);
    addCol('env_kind', 'ei.env_kind');
    addCol('env_id', 'ei.env_id');
    if (includeEnvLabel) addCol('env_label', 'ei.env_label');
    addCol('model', 'ei.model');
    addCol('thinking_effort', 'ei.thinking_effort');
    addCol('input_tokens', 'ei.input_tokens');
    addCol('output_tokens', 'ei.output_tokens');
    addCol('cached_tokens', 'ei.cached_tokens');
    addCol('cache_write_tokens', 'ei.cache_write_tokens');
    addCol('total_tokens', 'ei.total_tokens');
    addCol('streaming_duration_seconds', 'ei.streaming_duration_seconds');
    addCol('ttft_seconds', 'ei.ttft_seconds');
    if (includeSessionRawIdCols) addCol('source_id', 'ei.source_id');
    if (includeSessionRawIdCols) addCol('db_file', 'ei.db_file');
    if (needLegacyLockCols) addCol('legacy_event_key', 'ei.legacy_event_key');
    if (includeSessionRawIdCols) addCol('trajectory_id', hasTrajectoryIdCol ? 'ei.trajectory_id' : "'' AS trajectory_id");
    if (includeGenerationIndex) addCol('generation_index', hasGenerationIndexCol ? 'ei.generation_index' : 'NULL AS generation_index');
    if (needLegacyLockCols) addCol('execution', hasExecutionCol ? 'ei.execution' : "'' AS execution");
    if (includeAccountType) {
        addCol('account_type', hasAccountTypeCol ? "COALESCE(NULLIF(ei.account_type, ''), 'unknown') AS account_type" : "'unknown' AS account_type");
    }
    if (includeTimestampKind) addCol('timestamp_kind', hasTimestampKindCol ? 'ei.timestamp_kind' : "'' AS timestamp_kind");
    addCol('turn_index', hasTurnIndexCol ? 'ei.turn_index' : 'NULL AS turn_index');
    addCol('turn_active_seconds', hasTurnActiveCol ? 'ei.turn_active_seconds' : 'NULL AS turn_active_seconds');
    addCol('turn_tool_calls', hasTurnToolCallsCol ? 'ei.turn_tool_calls' : 'NULL AS turn_tool_calls');
    addCol('lock_usd', options.hasRateLocks ? 'rl.usd AS lock_usd' : 'NULL AS lock_usd');
    addCol('lock_unit_price', options.hasRateLocks ? `${ratePriceExpr} AS lock_unit_price` : 'NULL AS lock_unit_price');
    if (projectSessionGroupKey) {
        addCol('session_group_key', `${buildPureSqlSessionGroupOrderExpr('ei')} AS session_group_key`);
    }

    const colIdxByName = new Map<string, number>();
    const colNames: string[] = [];
    for (let i = 0; i < selectItems.length; i++) {
        const name = selectItems[i]!.name;
        colIdxByName.set(name, i);
        colNames.push(name);
    }
    const idxOf = (name: string): number => colIdxByName.get(name) ?? -1;
    const columns: InsightSelectColumnMap = {
        colNames,
        event_key: idxOf('event_key'),
        timestamp: idxOf('timestamp'),
        account_id: idxOf('account_id'),
        account_email_lower: idxOf('account_email_lower'),
        account_confidence: idxOf('account_confidence'),
        env_kind: idxOf('env_kind'),
        env_id: idxOf('env_id'),
        env_label: idxOf('env_label'),
        model: idxOf('model'),
        thinking_effort: idxOf('thinking_effort'),
        input_tokens: idxOf('input_tokens'),
        output_tokens: idxOf('output_tokens'),
        cached_tokens: idxOf('cached_tokens'),
        cache_write_tokens: idxOf('cache_write_tokens'),
        total_tokens: idxOf('total_tokens'),
        streaming_duration_seconds: idxOf('streaming_duration_seconds'),
        ttft_seconds: idxOf('ttft_seconds'),
        source_id: idxOf('source_id'),
        db_file: idxOf('db_file'),
        legacy_event_key: idxOf('legacy_event_key'),
        trajectory_id: idxOf('trajectory_id'),
        generation_index: idxOf('generation_index'),
        execution: idxOf('execution'),
        account_type: idxOf('account_type'),
        timestamp_kind: idxOf('timestamp_kind'),
        turn_index: idxOf('turn_index'),
        turn_active_seconds: idxOf('turn_active_seconds'),
        turn_tool_calls: idxOf('turn_tool_calls'),
        lock_usd: idxOf('lock_usd'),
        lock_unit_price: idxOf('lock_unit_price'),
        session_group_key: idxOf('session_group_key'),
    };

    const selectExprSql = selectItems.map((item) => item.expr).join(', ');
    const buildSelectCols = (tableScanHint: string) =>
        options.hasRateLocks
            ? `SELECT ${selectExprSql}
           FROM ${src.table} ei${tableScanHint}
           LEFT JOIN rate_locks rl ON rl.event_key = ei.event_key
           ${rateProfileJoin}`
            : `SELECT ${selectExprSql}
           FROM ${src.table} ei${tableScanHint}`;
    const selectCols = buildSelectCols('');

    // P1-03: When filtering by explicit accountId + non-conflicting legacy email that DOES have email-only index rows,
    // split into two mutually exclusive UNION ALL branches so SQLite uses event_index_synth_acc_time and
    // event_index_synth_email_time instead of degrading to a full time-window scan.
    const filterAccId = (options.filter?.accountId ?? 'all').trim() || 'all';
    const filterAccEmail = (options.filter?.accountEmail ?? '').trim().toLowerCase();
    const shouldUseDisjointUnion = Boolean(
        options.conn &&
        filterAccId !== 'all' &&
        filterAccId !== 'unattributed' &&
        !filterAccId.includes('@') &&
        filterAccEmail &&
        hasLegacyEmailOnlyIndexRows(options.conn, filterAccEmail)
    );
    if (shouldUseDisjointUnion) {
        const envFilt = buildEventIndexFilterWhere({ environmentId: options.filter?.environmentId }, 'ei', options.conn);
        const branch1Where = [...baseWhereParts, 'ei.account_id = ?', ...envFilt.clauses].join(' AND ');
        const branch2Where = [...baseWhereParts, "ei.account_id = ''", 'ei.account_email_lower = ?', ...envFilt.clauses].join(' AND ');
        const branch1Params = [...baseParams, filterAccId, ...envFilt.params];
        const branch2Params = [...baseParams, filterAccEmail, ...envFilt.params];
        const unionSql = `${selectCols} WHERE ${branch1Where} UNION ALL ${selectCols} WHERE ${branch2Where}`;
        if (options.orderBySessionGroup) {
            const orderExpr = projectSessionGroupKey ? 'u.session_group_key' : buildPureSqlSessionGroupOrderExpr('u');
            const sql = `SELECT * FROM (${unionSql}) u ORDER BY ${orderExpr}`;
            return { sql, params: [...branch1Params, ...branch2Params], columns };
        }
        return { sql: unionSql, params: [...branch1Params, ...branch2Params], columns };
    }

    const whereParts = [...baseWhereParts];
    const params = [...baseParams];
    let hasSelectiveFilter = false;
    if (options.filter) {
        const filt = buildEventIndexFilterWhere(options.filter, 'ei', options.conn);
        if (filt.clauses.length > 0) hasSelectiveFilter = true;
        whereParts.push(...filt.clauses);
        params.push(...filt.params);
    }
    const hasLowerTimeBound = typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0;
    // Unfiltered full-history v3 scan: avoid non-covering partial indexes (events_active_order / events_active_env_time)
    // while keeping index lookup plans intact whenever a lower time bound, account, or environment filter is active.
    const finalSelectCols = src.isV3 && !hasLowerTimeBound && !hasSelectiveFilter ? buildSelectCols(' NOT INDEXED') : selectCols;
    const whereSql = `WHERE ${whereParts.join(' AND ')}`;
    const orderSql = options.orderBySessionGroup
        ? ` ORDER BY ${projectSessionGroupKey ? 'session_group_key' : buildPureSqlSessionGroupOrderExpr('ei')}`
        : '';
    return { sql: `${finalSelectCols} ${whereSql}${orderSql}`, params, columns };
}

const REQUIRED_EVENT_INDEX_COLUMNS = [
    'event_key',
    'timestamp',
    'account_id',
    'account_email_lower',
    'account_confidence',
    'env_kind',
    'env_id',
    'env_label',
    'model',
    'thinking_effort',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'cache_write_tokens',
    'total_tokens',
    'source_id',
    'db_file',
    'legacy_event_key',
    'is_synthetic',
    'trajectory_id',
    'generation_index',
    'execution',
    'account_type',
    'timestamp_kind',
    'turn_index',
    'turn_active_seconds',
    'turn_tool_calls',
] as const;

export function hasRequiredEventIndexColumns(db: DatabaseSync): boolean {
    try {
        const cols = new Set(
            (db.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>)
                .map(c => String(c.name ?? ''))
        );
        return REQUIRED_EVENT_INDEX_COLUMNS.every(col => cols.has(col));
    } catch {
        return false;
    }
}

export function isEventIndexCurrent(
    db: DatabaseSync,
    revision: number,
    options?: { verifyCounts?: boolean },
): boolean {
    if (hasV3EventsTable(db)) {
        return true;
    }
    try {
        const schemaRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_schema'").get() as { value?: unknown } | undefined;
        if (schemaRow?.value !== EVENT_INDEX_SCHEMA_VERSION) return false;
        const revRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_rev'").get() as { value?: unknown } | undefined;
        if (revRow?.value !== String(revision)) return false;
        const phaseRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get() as { value?: unknown } | undefined;
        if (phaseRow?.value) return false;
        // B07-05: Verify physical columns match the advertised schema version so mixed-schema ledgers fall back cleanly.
        if (!hasRequiredEventIndexColumns(db)) return false;
        // P1-03: Avoid full-table COUNT(*) scans on hot read/write paths; full table verification runs on maintenance/backfill checks.
        if (options?.verifyCounts) {
            const aliasRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_aliases'").get() as { value?: unknown } | undefined;
            if (aliasRow?.value !== undefined) {
                const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                if (aliasRow.value !== String(aliasCount)) return false;
            }
            const evCountRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_events_n'").get() as { value?: unknown } | undefined;
            if (evCountRow?.value !== undefined) {
                const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                if (evCountRow.value !== String(eventsCount)) return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

export interface LegacyRateLockVerifier {
    canInheritLegacyLock(eventKey: string, legacyKey: string, eventMeta?: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>): boolean;
}

/**
 * 统一判定某规范事件是否允许回退继承 `legacyKey` 对应的费率锁：
 * 1. `event_aliases` 明确将 `legacyKey` 指向 `eventKey` 时允许（但若存在不兼容的独立 `events[legacyKey]` 行则拒绝）；
 * 2. `event_aliases` 将 `legacyKey` 指向其他规范事件时拒绝；
 * 3. `event_aliases` 无记录时，仅当 `events` 中既无不兼容的 `events[legacyKey]` 主行、也无其他活跃事件共享同一 `legacy_event_key` 时，才允许继承孤立历史锁。
 */
export function createLegacyRateLockVerifier(
    db: DatabaseSync,
    options?: { cacheResults?: boolean },
): LegacyRateLockVerifier {
    const cacheResults = options?.cacheResults !== false;
    const isV3 = hasV3EventsTable(db);
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const hasEvents = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
    const hasEventIndex = !isV3 && Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_index'").get()?.ok);
    const useIndexForSiblingCheck = !isV3 && cacheResults && hasEventIndex && (() => {
        try {
            const rev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            return isEventIndexCurrent(db, rev);
        } catch {
            return false;
        }
    })();
    const tryPrepare = (sql: string) => {
        try {
            return db.prepare(sql);
        } catch {
            return null;
        }
    };
    const selectAlias = hasAliases ? tryPrepare('SELECT event_key FROM event_aliases WHERE legacy_key = ?') : null;
    const selectEventByKey = hasEvents
        ? tryPrepare(isV3 ? `SELECT ${V3_EVENTS_SELECT_EVENT_COLS('e')} FROM events e WHERE e.event_key = ?` : 'SELECT payload FROM events WHERE event_key = ?')
        : null;
    const selectSiblingFromIndex = isV3
        ? tryPrepare('SELECT event_key FROM events WHERE is_superseded = 0 AND legacy_event_key = ? AND event_key <> ? LIMIT 1')
        : useIndexForSiblingCheck
            ? tryPrepare('SELECT event_key FROM event_index WHERE legacy_event_key = ? AND event_key <> ? LIMIT 1')
            : null;
    const selectSiblingFromEvents = !isV3 && !useIndexForSiblingCheck && hasEvents
        ? tryPrepare(
            hasAliases
                ? "SELECT e.event_key FROM events e LEFT JOIN event_aliases a ON a.legacy_key = e.event_key WHERE a.legacy_key IS NULL AND e.event_key <> ? AND json_extract(e.payload, '$.legacy_event_key') = ? LIMIT 1"
                : "SELECT e.event_key FROM events e WHERE e.event_key <> ? AND json_extract(e.payload, '$.legacy_event_key') = ? LIMIT 1"
        )
        : null;
    const cache = cacheResults ? new Map<string, boolean>() : null;

    const decodeLegacyEventRow = (row: Record<string, unknown> | undefined): LedgerEvent | null => {
        if (!row) return null;
        if (isV3) {
            return typeof row.event_key === 'string' && row.event_key ? v3RowToLedgerEvent(row) : null;
        }
        if (!row.payload) return null;
        try {
            return JSON.parse(String(row.payload)) as LedgerEvent;
        } catch {
            return null;
        }
    };

    const check = (
        eventKey: string,
        legacyKey: string,
        eventMeta?: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
    ): boolean => {
        if (!eventKey || !legacyKey || eventKey === legacyKey) return false;
        const aliasRow = selectAlias?.get(legacyKey) as { event_key?: unknown } | undefined;
        if (aliasRow && typeof aliasRow.event_key === 'string' && aliasRow.event_key) {
            if (aliasRow.event_key !== eventKey) return false;
            if (selectEventByKey && eventMeta) {
                const legacyEvRow = selectEventByKey.get(legacyKey) as Record<string, unknown> | undefined;
                if (legacyEvRow) {
                    const parsed = decodeLegacyEventRow(legacyEvRow);
                    if (!parsed || !isCompatibleLegacyEventMatch(eventMeta, parsed)) return false;
                }
            }
            return true;
        }
        if (selectEventByKey) {
            const legacyEvRow = selectEventByKey.get(legacyKey) as Record<string, unknown> | undefined;
            if (legacyEvRow && (isV3 ? Boolean(legacyEvRow.event_key) : Boolean(legacyEvRow.payload))) {
                if (!eventMeta) return false;
                const parsed = decodeLegacyEventRow(legacyEvRow);
                if (!parsed || !isCompatibleLegacyEventMatch(eventMeta, parsed)) return false;
            }
        }
        if (selectSiblingFromIndex) {
            if (selectSiblingFromIndex.get(legacyKey, eventKey)) return false;
        } else if (selectSiblingFromEvents) {
            if (selectSiblingFromEvents.get(eventKey, legacyKey)) return false;
        }
        return true;
    };

    return {
        canInheritLegacyLock(eventKey, legacyKey, eventMeta) {
            if (!eventKey || !legacyKey || eventKey === legacyKey) return false;
            if (!cache) return check(eventKey, legacyKey, eventMeta);
            const cacheKey = `${eventKey}\0${legacyKey}`;
            const cached = cache.get(cacheKey);
            if (cached !== undefined) return cached;
            const allowed = check(eventKey, legacyKey, eventMeta);
            if (cache.size < 8192) cache.set(cacheKey, allowed);
            return allowed;
        },
    };
}
