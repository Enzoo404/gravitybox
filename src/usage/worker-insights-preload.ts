import type { DatabaseSync } from 'node:sqlite';
import {
    buildEventIndexFilterWhere,
    isEventIndexCurrent,
    resolveCanonicalScopedSessionKey,
} from '../usage-aggregate.js';
import { createLocalDatePartsResolver } from '../usage-summary-builder.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';
import {
    matchesInsightEnvironmentFilter,
    normalizeInsightBaseModel,
    sanitizePublicModelDisplayName,
    type InsightsPreloadedMeta,
    type InsightsQueryOptions,
    type LedgerScopeRollup,
    type LedgerScopeRollupAccount,
    type LedgerScopeRollupEnvironment,
} from '../usage-insights.js';
import {
    resolveAnnualPrevYearBounds,
    type AnnualReportPreloadedMeta,
    type AnnualReportQueryOptions,
    type resolveAnnualReportBounds,
} from '../annual-report.js';
import { hasV3EventsTable, resolveActiveEventsSource } from './ledger-schema-v3.js';

const ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD = 90_000;

/**
 * Build an integer `CASE WHEN timestamp >= ? THEN <year> ... END` expression covering the ledger's
 * local calendar years `[minYear..maxYear]`, eliminating per-row SQLite `strftime(..., 'localtime')` syscalls.
 */
function buildLocalYearCaseSql(
    conn: DatabaseSync,
    table: string,
    activeNonSynth: string,
    asOfExclusiveSec: number,
): { expr: string; params: number[]; hasRows: boolean } {
    const boundsRow = conn.prepare(
        `SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM ${table} WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?`
    ).get(asOfExclusiveSec) as { min_ts?: unknown; max_ts?: unknown } | undefined;
    const minTs = Number(boundsRow?.min_ts ?? 0);
    const maxTs = Number(boundsRow?.max_ts ?? 0);
    if (!Number.isFinite(minTs) || !Number.isFinite(maxTs) || minTs <= 0 || maxTs <= 0 || maxTs < minTs) {
        return { expr: '0', params: [], hasRows: false };
    }
    const minYear = Math.max(2020, Math.min(2100, new Date(minTs * 1000).getFullYear()));
    const maxYear = Math.max(minYear, Math.min(2100, new Date(maxTs * 1000).getFullYear()));
    if (maxYear - minYear > 80) {
        return {
            expr: "CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER)",
            params: [],
            hasRows: true,
        };
    }
    const clauses: string[] = [];
    const params: number[] = [];
    // Evaluate descending so each branch is a single `timestamp >= yearStartSec` integer comparison.
    const nextYearAfterMaxStart = Math.floor(new Date(maxYear + 1, 0, 1, 0, 0, 0, 0).getTime() / 1000);
    clauses.push('WHEN timestamp >= ? THEN 0');
    params.push(nextYearAfterMaxStart);
    for (let y = maxYear; y >= minYear; y--) {
        const yearStartSec = Math.floor(new Date(y, 0, 1, 0, 0, 0, 0).getTime() / 1000);
        clauses.push(`WHEN timestamp >= ? THEN ${y}`);
        params.push(yearStartSec);
    }
    return {
        expr: `CASE ${clauses.join(' ')} ELSE 0 END`,
        params,
        hasRows: true,
    };
}

export function isEventIndexReadyForInsights(conn: DatabaseSync): boolean {
    if (hasV3EventsTable(conn)) return true;
    const hasRevisions = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
    const currentRev = hasRevisions
        ? Number(conn.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0)
        : 0;
    return isEventIndexCurrent(conn, currentRev);
}

export function mergeScopeRollupRows(
    rows: Array<{
        account_id?: unknown;
        account_email_lower?: unknown;
        env_kind?: unknown;
        env_id?: unknown;
        env_label?: unknown;
        tok?: unknown;
        req?: unknown;
    }>,
): LedgerScopeRollup {
    const accMap = new Map<string, LedgerScopeRollupAccount>();
    const envMap = new Map<string, LedgerScopeRollupEnvironment>();
    for (const row of rows) {
        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
        const tok = Math.max(0, Number(row.tok ?? 0));
        const req = Math.max(0, Number(row.req ?? 0));
        const accKey = `${aid}\0${aem}`;
        const prevAcc = accMap.get(accKey);
        if (prevAcc) {
            prevAcc.total_tokens += tok;
            prevAcc.request_count += req;
        } else {
            accMap.set(accKey, { account_id: aid, account_email_lower: aem, total_tokens: tok, request_count: req });
        }
        const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
        const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
        const elabel = typeof row.env_label === 'string' ? row.env_label.trim() : '';
        if (eid) {
            const prevEnv = envMap.get(eid);
            if (prevEnv) {
                prevEnv.total_tokens += tok;
                prevEnv.request_count += req;
                if (!prevEnv.env_label && elabel) prevEnv.env_label = elabel;
            } else {
                envMap.set(eid, { env_kind: kind, env_id: eid, env_label: elabel, total_tokens: tok, request_count: req });
            }
        }
    }
    return {
        accounts: [...accMap.values()],
        environments: [...envMap.values()],
    };
}

function appendAccountIdentityPair(
    row: { account_id?: unknown; account_email_lower?: unknown },
    pairKeySet: Set<string>,
    accountIdentityPairs: Array<readonly [string, string]>,
): void {
    const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
    const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
    if (!aid || !aem) return;
    const pk = `${aid}\0${aem}`;
    if (!pairKeySet.has(pk)) {
        pairKeySet.add(pk);
        accountIdentityPairs.push([aid, aem]);
    }
}

function preloadGlobalScopeAndIdentityPairs(
    conn: DatabaseSync,
    table: string,
    isV3: boolean,
    activeNonSynth: string,
    asOfExclusiveSec: number,
    includeScopeRollup: boolean,
    pairKeySet: Set<string>,
    accountIdentityPairs: Array<readonly [string, string]>,
): LedgerScopeRollup | undefined {
    const tableScanHint = isV3 ? ' NOT INDEXED' : '';
    if (includeScopeRollup) {
        const globalRows = conn.prepare(
            `SELECT account_id, account_email_lower, env_kind, env_id, env_label,
                    COALESCE(SUM(total_tokens), 0) AS tok, COUNT(*) AS req
             FROM ${table}${tableScanHint}
             WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?
             GROUP BY account_id, account_email_lower, env_kind, env_id, env_label`
        ).all(asOfExclusiveSec) as Array<{
            account_id?: unknown;
            account_email_lower?: unknown;
            env_kind?: unknown;
            env_id?: unknown;
            env_label?: unknown;
            tok?: unknown;
            req?: unknown;
        }>;
        const scopeRollup = mergeScopeRollupRows(globalRows);
        for (const row of globalRows) {
            appendAccountIdentityPair(row, pairKeySet, accountIdentityPairs);
        }
        return scopeRollup;
    }
    for (const row of conn.prepare(
        `SELECT DISTINCT account_id, account_email_lower FROM ${table}${tableScanHint} WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower <> ''`
    ).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
        if (aid && aem) accountIdentityPairs.push([aid, aem]);
    }
    return undefined;
}

export function preloadInsightsMetaFromIndex(
    conn: DatabaseSync,
    queryOpts: InsightsQueryOptions,
    windowStartSec: number | null,
    asOfExclusiveSec: number,
): { meta: InsightsPreloadedMeta; windowRowCount: number; scopeRollup?: LedgerScopeRollup } {
    const src = resolveActiveEventsSource(conn);
    const activeNonSynth = src.nonSyntheticActiveCond();
    const fullFilt = buildEventIndexFilterWhere(queryOpts, '', conn);
    const accOnlyFilt = buildEventIndexFilterWhere({
        accountId: queryOpts.accountId,
        accountEmail: queryOpts.accountEmail,
    }, '', conn);
    const filterEnvId = (queryOpts.environmentId ?? 'all').trim() || 'all';
    const years = new Set<number>();
    let hasSsh = false;
    const envTotalsMap = new Map<string, { id: string; kind: 'local' | 'ssh'; total_tokens: number; request_count: number }>();
    const pairKeySet = new Set<string>();
    const accountIdentityPairs: Array<readonly [string, string]> = [];
    let windowRowCount = 0;
    let scopeRollup: LedgerScopeRollup | undefined;

    const addEnvTotal = (kind: 'local' | 'ssh', id: string, tok: number, req: number) => {
        if (!id) return;
        const prev = envTotalsMap.get(id);
        if (prev) {
            prev.total_tokens += tok;
            prev.request_count += req;
        } else {
            envTotalsMap.set(id, { id, kind, total_tokens: tok, request_count: req });
        }
    };

    const yearCase = buildLocalYearCaseSql(conn, src.table, activeNonSynth, asOfExclusiveSec);

    if (accOnlyFilt.clauses.length === 0) {
        // Single-pass merged rollup: computes years, hasSsh, envTotals, accountIdentityPairs, windowRowCount, and scopeRollup in ONE scan.
        const inWinExpr = windowStartSec !== null ? 'CASE WHEN timestamp >= ? THEN 1 ELSE 0 END' : '1';
        const fullScanHint = src.isV3 ? ' NOT INDEXED' : '';
        const sql = `SELECT env_kind, env_id, env_label, account_id, account_email_lower,
                            ${yearCase.expr} AS y,
                            ${inWinExpr} AS in_win,
                            COALESCE(SUM(total_tokens), 0) AS tok,
                            COUNT(*) AS req
                     FROM ${src.table}${fullScanHint}
                     WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?
                     GROUP BY env_kind, env_id, env_label, account_id, account_email_lower, y, in_win`;
        const rows = (windowStartSec !== null
            ? conn.prepare(sql).all(...yearCase.params, windowStartSec, asOfExclusiveSec)
            : conn.prepare(sql).all(...yearCase.params, asOfExclusiveSec)) as Array<{
                env_kind?: unknown;
                env_id?: unknown;
                env_label?: unknown;
                account_id?: unknown;
                account_email_lower?: unknown;
                y?: unknown;
                in_win?: unknown;
                tok?: unknown;
                req?: unknown;
            }>;
        for (const row of rows) {
            const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
            const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
            const tok = Math.max(0, Number(row.tok ?? 0));
            const req = Math.max(0, Number(row.req ?? 0));
            const inWin = Number(row.in_win ?? 0) === 1;
            if (kind === 'ssh') hasSsh = true;
            const envMatches = matchesInsightEnvironmentFilter(kind, eid, filterEnvId);
            if (envMatches) {
                const y = Number(row.y);
                if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                if (inWin) windowRowCount += req;
            }
            if (inWin && eid) {
                addEnvTotal(kind, eid, tok, req);
            }
            appendAccountIdentityPair(row, pairKeySet, accountIdentityPairs);
        }
        if (queryOpts.includeScopeRollup) {
            scopeRollup = mergeScopeRollupRows(rows);
        }
    } else {
        const inWinExpr = windowStartSec !== null ? 'CASE WHEN timestamp >= ? THEN 1 ELSE 0 END' : '1';
        const accWhere = [activeNonSynth, 'timestamp > 0', 'timestamp < ?', ...accOnlyFilt.clauses].join(' AND ');
        const sql = `SELECT env_kind, env_id,
                            ${yearCase.expr} AS y,
                            ${inWinExpr} AS in_win,
                            COALESCE(SUM(total_tokens), 0) AS tok,
                            COUNT(*) AS req
                     FROM ${src.table}
                     WHERE ${accWhere}
                     GROUP BY env_kind, env_id, y, in_win`;
        const params: Array<string | number> = windowStartSec !== null
            ? [...yearCase.params, windowStartSec, asOfExclusiveSec, ...accOnlyFilt.params]
            : [...yearCase.params, asOfExclusiveSec, ...accOnlyFilt.params];
        for (const row of conn.prepare(sql).all(...params) as Array<{
            env_kind?: unknown;
            env_id?: unknown;
            y?: unknown;
            in_win?: unknown;
            tok?: unknown;
            req?: unknown;
        }>) {
            const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
            const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
            const tok = Math.max(0, Number(row.tok ?? 0));
            const req = Math.max(0, Number(row.req ?? 0));
            const inWin = Number(row.in_win ?? 0) === 1;
            if (kind === 'ssh') hasSsh = true;
            if (matchesInsightEnvironmentFilter(kind, eid, filterEnvId)) {
                const y = Number(row.y);
                if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                if (inWin) windowRowCount += req;
            }
            if (inWin && eid) {
                addEnvTotal(kind, eid, tok, req);
            }
        }
        scopeRollup = preloadGlobalScopeAndIdentityPairs(
            conn,
            src.table,
            src.isV3,
            activeNonSynth,
            asOfExclusiveSec,
            Boolean(queryOpts.includeScopeRollup),
            pairKeySet,
            accountIdentityPairs,
        );
    }

    const environmentTotals = [...envTotalsMap.values()];
    const priorActiveDates = new Set<string>();
    const preWindowPromptSessionKeys = new Set<string>();
    if (windowStartSec !== null) {
        const cutoff = Math.min(windowStartSec, asOfExclusiveSec);
        const resolveLocalDateParts = createLocalDatePartsResolver();
        const whereParts = [activeNonSynth, 'timestamp > 0', 'timestamp < ?', ...fullFilt.clauses];
        const sql = `SELECT DISTINCT CAST(timestamp / 900 AS INTEGER) AS qb FROM ${src.table} WHERE ${whereParts.join(' AND ')}`;
        for (const row of conn.prepare(sql).all(cutoff, ...fullFilt.params) as Array<{ qb?: unknown }>) {
            const qb = Number(row.qb);
            if (!Number.isFinite(qb) || qb < 0) continue;
            const dateStr = resolveLocalDateParts(qb * 900).dateStr;
            if (dateStr.length === 10) priorActiveDates.add(dateStr);
        }
        // D14 & P0-05: Detect sessions that had prompt-bearing requests before windowStartSec AND also appear in window.
        // Deduplicate raw session columns in C (SELECT DISTINCT) and intersect in JS without SQLite UDF FFI roundtrips.
        if (windowRowCount > 0) {
            const inWinWhere = [
                activeNonSynth,
                'timestamp >= ?',
                'timestamp < ?',
                ...fullFilt.clauses,
            ].join(' AND ');
            const inWinKeys = new Set<string>();
            for (const row of conn.prepare(
                `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
                 FROM ${src.table}
                 WHERE ${inWinWhere}`
            ).iterate(cutoff, asOfExclusiveSec, ...fullFilt.params) as Iterable<Record<string, unknown>>) {
                const key = resolveCanonicalScopedSessionKey(row);
                if (key) inWinKeys.add(key);
            }
            if (inWinKeys.size > 0) {
                const preSessWhere = [
                    activeNonSynth,
                    'timestamp > 0',
                    'timestamp < ?',
                    '(input_tokens + cached_tokens + cache_write_tokens) > 0',
                    ...fullFilt.clauses,
                ].join(' AND ');
                for (const row of conn.prepare(
                    `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
                     FROM ${src.table}
                     WHERE ${preSessWhere}`
                ).iterate(cutoff, ...fullFilt.params) as Iterable<Record<string, unknown>>) {
                    const key = resolveCanonicalScopedSessionKey(row);
                    if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
                }
            }
        }
    }
    const useOrderedStream = windowRowCount > ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD;
    return {
        meta: {
            availableYears: years,
            hasAnySshData: hasSsh,
            environmentTotals,
            priorActiveDates,
            preWindowPromptSessionKeys,
            accountIdentityPairs,
            accountIdentityPairsComplete: true,
            streamOrderedBySessionGroup: useOrderedStream,
        },
        windowRowCount,
        ...(scopeRollup ? { scopeRollup } : {}),
    };
}

export function preloadAnnualMetaFromIndex(
    conn: DatabaseSync,
    queryOpts: AnnualReportQueryOptions,
    bounds: ReturnType<typeof resolveAnnualReportBounds>,
    nowMs: number,
): { meta: AnnualReportPreloadedMeta; windowRowCount: number; scopeRollup?: LedgerScopeRollup } {
    const src = resolveActiveEventsSource(conn);
    const activeNonSynth = src.nonSyntheticActiveCond();
    const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
    const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
    const filt = buildEventIndexFilterWhere(queryOpts, '', conn);
    const whereParts = [activeNonSynth, 'timestamp > 0', 'timestamp < ?', ...filt.clauses];
    const whereSql = whereParts.join(' AND ');
    const baseParams: Array<string | number> = [asOfExclusiveSec, ...filt.params];
    const years = new Set<number>();
    let minTs: number | null = null;
    let windowRowCount = 0;
    const pairKeySet = new Set<string>();
    const accountIdentityPairs: Array<readonly [string, string]> = [];
    let scopeRollup: LedgerScopeRollup | undefined;

    const inWinExpr = bounds.startSec > 0
        ? 'CASE WHEN timestamp >= ? AND timestamp < ? THEN 1 ELSE 0 END'
        : 'CASE WHEN timestamp < ? THEN 1 ELSE 0 END';
    const inWinParams: number[] = bounds.startSec > 0
        ? [bounds.startSec, effectiveEndExclusiveSec]
        : [effectiveEndExclusiveSec];

    const yearCase = buildLocalYearCaseSql(conn, src.table, activeNonSynth, asOfExclusiveSec);
    if (filt.clauses.length === 0) {
        const fullScanHint = src.isV3 ? ' NOT INDEXED' : '';
        const sql = `SELECT account_id, account_email_lower, env_kind, env_id, env_label,
                            ${yearCase.expr} AS y,
                            ${inWinExpr} AS in_win,
                            MIN(timestamp) AS min_ts,
                            COALESCE(SUM(total_tokens), 0) AS tok,
                            COUNT(*) AS req
                     FROM ${src.table}${fullScanHint}
                     WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?
                     GROUP BY account_id, account_email_lower, env_kind, env_id, env_label, y, in_win`;
        const rows = conn.prepare(sql).all(...yearCase.params, ...inWinParams, asOfExclusiveSec) as Array<{
            account_id?: unknown;
            account_email_lower?: unknown;
            env_kind?: unknown;
            env_id?: unknown;
            env_label?: unknown;
            y?: unknown;
            in_win?: unknown;
            min_ts?: unknown;
            tok?: unknown;
            req?: unknown;
        }>;
        for (const row of rows) {
            const y = Number(row.y);
            if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
            const mts = row.min_ts !== null && row.min_ts !== undefined ? Number(row.min_ts) : NaN;
            if (Number.isFinite(mts) && mts > 0 && (minTs === null || mts < minTs)) minTs = mts;
            if (Number(row.in_win ?? 0) === 1) windowRowCount += Math.max(0, Number(row.req ?? 0));
            appendAccountIdentityPair(row, pairKeySet, accountIdentityPairs);
        }
        if (queryOpts.includeScopeRollup) {
            scopeRollup = mergeScopeRollupRows(rows);
        }
    } else {
        const sql = `SELECT ${yearCase.expr} AS y,
                            ${inWinExpr} AS in_win,
                            MIN(timestamp) AS min_ts,
                            COUNT(*) AS req
                     FROM ${src.table}
                     WHERE ${whereSql}
                     GROUP BY y, in_win`;
        for (const row of conn.prepare(sql).all(...yearCase.params, ...inWinParams, ...baseParams) as Array<{
            y?: unknown;
            in_win?: unknown;
            min_ts?: unknown;
            req?: unknown;
        }>) {
            const y = Number(row.y);
            if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
            const mts = row.min_ts !== null && row.min_ts !== undefined ? Number(row.min_ts) : NaN;
            if (Number.isFinite(mts) && mts > 0 && (minTs === null || mts < minTs)) minTs = mts;
            if (Number(row.in_win ?? 0) === 1) windowRowCount += Math.max(0, Number(row.req ?? 0));
        }
        scopeRollup = preloadGlobalScopeAndIdentityPairs(
            conn,
            src.table,
            src.isV3,
            activeNonSynth,
            asOfExclusiveSec,
            Boolean(queryOpts.includeScopeRollup),
            pairKeySet,
            accountIdentityPairs,
        );
    }

    let prevYearSummary: AnnualReportPreloadedMeta['prevYearSummary'] = null;
    const prevBounds = resolveAnnualPrevYearBounds(bounds, nowMs);
    if (prevBounds && years.has(prevBounds.year)) {
        const prevWhere = `timestamp >= ? AND timestamp < ? AND ${whereSql}`;
        const prevParams: Array<string | number> = [prevBounds.startSec, prevBounds.endExclusiveSec, ...baseParams];
        const agg = conn.prepare(
            `SELECT COUNT(*) AS reqs, COALESCE(SUM(total_tokens), 0) AS tokens FROM ${src.table} WHERE ${prevWhere}`
        ).get(...prevParams) as { reqs?: unknown; tokens?: unknown } | undefined;
        const reqs = Number(agg?.reqs ?? 0);
        if (reqs > 0) {
            const resolveLocalDateParts = createLocalDatePartsResolver();
            const prevActiveDays = new Set<string>();
            for (const row of conn.prepare(
                `SELECT DISTINCT CAST(timestamp / 900 AS INTEGER) AS qb FROM ${src.table} WHERE ${prevWhere}`
            ).all(...prevParams) as Array<{ qb?: unknown }>) {
                const qb = Number(row.qb);
                if (!Number.isFinite(qb) || qb < 0) continue;
                const d = resolveLocalDateParts(qb * 900).dateStr;
                if (d.length === 10) prevActiveDays.add(d);
            }
            // D08: Aggregate by raw model in SQL, then normalize to base model in worker so index and fallback paths match identically
            const modelRows = conn.prepare(
                `SELECT model, COALESCE(SUM(total_tokens), 0) AS tok FROM ${src.table} WHERE ${prevWhere} GROUP BY model`
            ).all(...prevParams) as Array<{ model?: unknown; tok?: unknown }>;
            const normalizedTotals = new Map<string, number>();
            for (const r of modelRows) {
                const rawM = typeof r.model === 'string' ? r.model : '';
                const tok = Number(r.tok ?? 0);
                if (!rawM || !Number.isFinite(tok)) continue;
                const baseM = normalizeInsightBaseModel(resolveDatabaseModelFullName(rawM, null));
                normalizedTotals.set(baseM, (normalizedTotals.get(baseM) ?? 0) + tok);
            }
            let bestBaseModel: string | null = null;
            let bestTok = -1;
            for (const [m, tok] of normalizedTotals.entries()) {
                if (tok > bestTok || (tok === bestTok && (bestBaseModel === null || m.localeCompare(bestBaseModel) < 0))) {
                    bestTok = tok;
                    bestBaseModel = m;
                }
            }
            prevYearSummary = {
                year: prevBounds.year,
                total_tokens: Number(agg?.tokens ?? 0),
                total_requests: reqs,
                active_days: prevActiveDays.size,
                top_model: bestBaseModel ? sanitizePublicModelDisplayName(bestBaseModel) : null,
            };
        }
    }
    const useOrderedStream = windowRowCount > ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD;
    return {
        meta: {
            availableYears: years,
            firstEverTimestampSec: minTs && Number.isFinite(minTs) && minTs > 0 ? minTs : null,
            prevYearSummary,
            accountIdentityPairs,
            accountIdentityPairsComplete: true,
            streamOrderedBySessionGroup: useOrderedStream,
        },
        windowRowCount,
        ...(scopeRollup ? { scopeRollup } : {}),
    };
}

export function preloadFallbackAccountIdentityPairs(
    conn: DatabaseSync,
    asOfExclusiveSec: number,
): Array<readonly [string, string]> {
    const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
    if (!hasEvents) return [];
    if (hasV3EventsTable(conn)) {
        const pairs: Array<readonly [string, string]> = [];
        for (const row of conn.prepare(
            "SELECT DISTINCT account_id, account_email_lower FROM events NOT INDEXED WHERE is_superseded = 0 AND is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower <> ''"
        ).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
            const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
            const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
            if (aid && aem) pairs.push([aid, aem]);
        }
        return pairs;
    }
    const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const sql = hasAliases
        ? `SELECT DISTINCT
               trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) AS account_id,
               lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) AS account_email_lower
           FROM events e
           LEFT JOIN event_aliases a ON a.legacy_key = e.event_key
           WHERE a.legacy_key IS NULL
             AND e.timestamp > 0 AND e.timestamp < ?
             AND COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
             AND trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) <> ''
             AND lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) <> ''`
        : `SELECT DISTINCT
               trim(COALESCE(json_extract(events.payload, '$.account_id'), COALESCE(events.account_id, ''))) AS account_id,
               lower(trim(COALESCE(json_extract(events.payload, '$.account_email'), ''))) AS account_email_lower
           FROM events
           WHERE events.timestamp > 0 AND events.timestamp < ?
             AND COALESCE(json_extract(events.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
             AND trim(COALESCE(json_extract(events.payload, '$.account_id'), COALESCE(events.account_id, ''))) <> ''
             AND lower(trim(COALESCE(json_extract(events.payload, '$.account_email'), ''))) <> ''`;
    const pairs: Array<readonly [string, string]> = [];
    for (const row of conn.prepare(sql).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
        if (aid && aem) pairs.push([aid, aem]);
    }
    return pairs;
}
