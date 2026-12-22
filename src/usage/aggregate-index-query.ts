import type { DatabaseSync } from 'node:sqlite';
import {
    normalizeEventEnvironment,
    type LedgerEvent,
} from '../usage-types.js';
import {
    isCompatibleLegacyEventMatch,
    registerSessionGroupKeyFunction,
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

export function ensureEventIndexSchema(db: DatabaseSync): void {
    db.exec([
        "CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);",
        `CREATE TABLE IF NOT EXISTS event_index(
            event_key TEXT PRIMARY KEY,
            timestamp INTEGER NOT NULL,
            last_seq INTEGER NOT NULL DEFAULT 0,
            account_id TEXT NOT NULL DEFAULT '',
            account_email TEXT NOT NULL DEFAULT '',
            account_email_lower TEXT NOT NULL DEFAULT '',
            account_confidence TEXT NOT NULL DEFAULT 'unknown',
            env_kind TEXT NOT NULL DEFAULT 'local',
            env_id TEXT NOT NULL DEFAULT 'local',
            env_label TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL,
            thinking_effort TEXT NOT NULL DEFAULT '',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cached_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            streaming_duration_seconds REAL,
            ttft_seconds REAL,
            source_id TEXT NOT NULL DEFAULT '',
            db_file TEXT NOT NULL DEFAULT '',
            legacy_event_key TEXT NOT NULL DEFAULT '',
            is_synthetic INTEGER NOT NULL DEFAULT 0,
            trajectory_id TEXT NOT NULL DEFAULT '',
            generation_index INTEGER,
            execution TEXT NOT NULL DEFAULT '',
            account_type TEXT NOT NULL DEFAULT 'unknown',
            timestamp_kind TEXT NOT NULL DEFAULT '',
            turn_index INTEGER,
            turn_active_seconds REAL,
            turn_tool_calls INTEGER
        );`,
        "DROP INDEX IF EXISTS event_index_time;",
        "CREATE INDEX IF NOT EXISTS event_index_env_time ON event_index(env_id, timestamp);",
        "DROP INDEX IF EXISTS event_index_acc_time;",
        "CREATE INDEX IF NOT EXISTS event_index_synth_acc_time ON event_index(is_synthetic, account_id, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_synth_email_time ON event_index(is_synthetic, account_email_lower, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_synth_order ON event_index(is_synthetic, timestamp, last_seq, event_key);",
        "DROP INDEX IF EXISTS event_index_synth_time;",
    ].join('\n'));
    const existingCols = new Set(
        (db.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    if (!existingCols.has('trajectory_id')) {
        db.exec("ALTER TABLE event_index ADD COLUMN trajectory_id TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('generation_index')) {
        db.exec('ALTER TABLE event_index ADD COLUMN generation_index INTEGER;');
    }
    if (!existingCols.has('execution')) {
        db.exec("ALTER TABLE event_index ADD COLUMN execution TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('account_type')) {
        db.exec("ALTER TABLE event_index ADD COLUMN account_type TEXT NOT NULL DEFAULT 'unknown';");
    }
    if (!existingCols.has('timestamp_kind')) {
        db.exec("ALTER TABLE event_index ADD COLUMN timestamp_kind TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('turn_index')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_index INTEGER;');
    }
    if (!existingCols.has('turn_active_seconds')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_active_seconds REAL;');
    }
    if (!existingCols.has('turn_tool_calls')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_tool_calls INTEGER;');
    }
}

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

export function buildInsightEventIndexSelectQuery(options: {
    hasRateLocks: boolean;
    startSec?: number | null;
    endExclusiveSec?: number | null;
    filter?: EventIndexFilter;
    orderBySessionGroup?: boolean;
    conn?: DatabaseSync;
}): { sql: string; params: Array<string | number> } {
    const src = options.conn ? resolveActiveEventsSource(options.conn) : {
        isV3: false,
        table: 'event_index' as const,
        activeCond: () => '1 = 1',
        nonSyntheticActiveCond: (alias = '') => `${alias ? `${alias}.` : ''}is_synthetic = 0`,
        seqCol: 'last_seq' as const,
    };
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
    const extColsSelect = [
        hasTrajectoryIdCol ? 'ei.trajectory_id' : "'' AS trajectory_id",
        hasGenerationIndexCol ? 'ei.generation_index' : 'NULL AS generation_index',
        hasExecutionCol ? 'ei.execution' : "'' AS execution",
        hasAccountTypeCol ? "COALESCE(NULLIF(ei.account_type, ''), 'unknown') AS account_type" : "'unknown' AS account_type",
    ].join(', ');
    const tsKindSelect = hasTimestampKindCol ? 'ei.timestamp_kind' : "'' AS timestamp_kind";
    const turnColsSelect = [
        hasTurnIndexCol ? 'ei.turn_index' : 'NULL AS turn_index',
        hasTurnActiveCol ? 'ei.turn_active_seconds' : 'NULL AS turn_active_seconds',
        hasTurnToolCallsCol ? 'ei.turn_tool_calls' : 'NULL AS turn_tool_calls',
    ].join(', ');
    const hasRateProfiles = Boolean(options.hasRateLocks && options.conn && hasRateProfilesTable(options.conn));
    const rateProfileJoin = rateProfilesLeftJoinSql('rl', 'rp', hasRateProfiles);
    const ratePriceExpr = resolvedRatePriceExpr('rl', 'rp', hasRateProfiles);
    const accConfExpr = src.isV3 ? "COALESCE(NULLIF(ei.account_confidence, ''), 'unknown') AS account_confidence" : 'ei.account_confidence';
    const buildSelectCols = (tableScanHint: string) =>
        options.hasRateLocks
            ? `SELECT ei.event_key, ei.timestamp, ei.account_id, ei.account_email_lower, ${accConfExpr}, ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort,
                  ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens,
                  ei.streaming_duration_seconds, ei.ttft_seconds, ei.source_id, ei.db_file, ei.legacy_event_key,
                  ${extColsSelect}, ${tsKindSelect}, ${turnColsSelect},
                  rl.usd AS lock_usd, ${ratePriceExpr} AS lock_unit_price
           FROM ${src.table} ei${tableScanHint}
           LEFT JOIN rate_locks rl ON rl.event_key = ei.event_key
           ${rateProfileJoin}`
            : `SELECT ei.event_key, ei.timestamp, ei.account_id, ei.account_email_lower, ${accConfExpr}, ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort,
                  ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens,
                  ei.streaming_duration_seconds, ei.ttft_seconds, ei.source_id, ei.db_file, ei.legacy_event_key,
                  ${extColsSelect}, ${tsKindSelect}, ${turnColsSelect},
                  NULL AS lock_usd, NULL AS lock_unit_price
           FROM ${src.table} ei${tableScanHint}`;
    const selectCols = buildSelectCols('');
    if (options.orderBySessionGroup && options.conn) {
        registerSessionGroupKeyFunction(options.conn);
    }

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
            const sql = `SELECT * FROM (${unionSql}) u ORDER BY gb_session_group_key(u.env_kind, u.env_id, u.env_label, u.trajectory_id, u.source_id, u.db_file), u.timestamp`;
            return { sql, params: [...branch1Params, ...branch2Params] };
        }
        return { sql: unionSql, params: [...branch1Params, ...branch2Params] };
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
        ? ' ORDER BY gb_session_group_key(ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file), ei.timestamp'
        : '';
    return { sql: `${finalSelectCols} ${whereSql}${orderSql}`, params };
}

export function extractEventIndexTuple(event: LedgerEvent, lastSeq = 0) {
    const evEnv = normalizeEventEnvironment(event);
    const isSynthetic =
        event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db' ? 1 : 0;
    const accId = typeof event.account_id === 'string' ? event.account_id.trim() : '';
    const accEmail = typeof event.account_email === 'string' ? event.account_email.trim() : '';
    const genIndex =
        typeof event.generation_index === 'number' && Number.isSafeInteger(event.generation_index) && event.generation_index >= 0
            ? event.generation_index
            : null;
    const accType =
        event.account_type === 'consumer' || event.account_type === 'enterprise_vertex'
            ? event.account_type
            : 'unknown';
    return {
        event_key: event.event_key!,
        timestamp: event.timestamp_seconds ?? 0,
        last_seq: lastSeq,
        account_id: accId,
        account_email: accEmail,
        account_email_lower: accEmail.toLowerCase(),
        account_confidence: event.account_confidence ?? 'unknown',
        env_kind: evEnv.kind,
        env_id: evEnv.id,
        env_label: evEnv.label,
        model: event.model,
        thinking_effort: event.thinking_effort ?? '',
        input_tokens: event.input_tokens ?? 0,
        output_tokens: event.output_tokens ?? 0,
        cached_tokens: event.cached_tokens ?? 0,
        cache_write_tokens: event.cache_write_tokens ?? 0,
        total_tokens: event.total_tokens ?? 0,
        streaming_duration_seconds:
            typeof event.streaming_duration_seconds === 'number' && Number.isFinite(event.streaming_duration_seconds)
                ? event.streaming_duration_seconds
                : null,
        ttft_seconds:
            typeof event.ttft_seconds === 'number' && Number.isFinite(event.ttft_seconds)
                ? event.ttft_seconds
                : null,
        source_id: typeof event.source_id === 'string' ? event.source_id : '',
        db_file: typeof event.db_file === 'string' ? event.db_file : '',
        legacy_event_key: typeof event.legacy_event_key === 'string' ? event.legacy_event_key : '',
        is_synthetic: isSynthetic,
        trajectory_id: typeof event.trajectory_id === 'string' ? event.trajectory_id.trim() : '',
        generation_index: genIndex,
        execution: typeof event.execution === 'string' ? event.execution : '',
        account_type: accType,
        timestamp_kind: event.timestamp_kind === 'end' ? 'end' : event.timestamp_kind === 'start' ? 'start' : '',
        turn_index:
            typeof event.turn_index === 'number' && Number.isSafeInteger(event.turn_index) && event.turn_index > 0
                ? event.turn_index
                : null,
        turn_active_seconds:
            typeof event.turn_active_seconds === 'number' && Number.isFinite(event.turn_active_seconds) && event.turn_active_seconds >= 0 && event.turn_active_seconds <= 86400
                ? event.turn_active_seconds
                : null,
        turn_tool_calls:
            typeof event.turn_tool_calls === 'number' && Number.isSafeInteger(event.turn_tool_calls) && event.turn_tool_calls >= 0
                ? event.turn_tool_calls
                : null,
    };
}

export const UPSERT_EVENT_INDEX_SQL = `INSERT OR REPLACE INTO event_index(
    event_key,timestamp,last_seq,account_id,account_email,account_email_lower,account_confidence,
    env_kind,env_id,env_label,model,thinking_effort,
    input_tokens,output_tokens,cached_tokens,cache_write_tokens,total_tokens,
    streaming_duration_seconds,ttft_seconds,source_id,db_file,legacy_event_key,is_synthetic,
    trajectory_id,generation_index,execution,account_type,timestamp_kind,
    turn_index,turn_active_seconds,turn_tool_calls
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

export function runUpsertEventIndex(
    stmt: ReturnType<DatabaseSync['prepare']>,
    event: LedgerEvent,
    lastSeq = 0
): void {
    const t = extractEventIndexTuple(event, lastSeq);
    stmt.run(
        t.event_key,
        t.timestamp,
        t.last_seq,
        t.account_id,
        t.account_email,
        t.account_email_lower,
        t.account_confidence,
        t.env_kind,
        t.env_id,
        t.env_label,
        t.model,
        t.thinking_effort,
        t.input_tokens,
        t.output_tokens,
        t.cached_tokens,
        t.cache_write_tokens,
        t.total_tokens,
        t.streaming_duration_seconds,
        t.ttft_seconds,
        t.source_id,
        t.db_file,
        t.legacy_event_key,
        t.is_synthetic,
        t.trajectory_id,
        t.generation_index,
        t.execution,
        t.account_type,
        t.timestamp_kind,
        t.turn_index,
        t.turn_active_seconds,
        t.turn_tool_calls
    );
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
