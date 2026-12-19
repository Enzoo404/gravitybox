import { resolveActiveEventsSource } from './ledger-schema-v3.js';
import type { DatabaseSync } from 'node:sqlite';
import type {
    QuotaCycleSnapshotQueryOptions,
    QuotaCycleSnapshotRow,
} from '../quota-cycle-snapshots.js';

export function buildQuotaCycleSnapshotFilter(
    query: QuotaCycleSnapshotQueryOptions = {},
    options?: { hasObservationsTable?: boolean; deferAsOfMinUsedCheck?: boolean }
): { whereSql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    // D13: Unify account identity matching with buildIndexFilterWhere (all / unattributed / email-form accountId / accountEmail)
    const rawAccId = typeof query.accountId === 'string' ? query.accountId.trim() : '';
    const rawAccEmail = typeof query.accountEmail === 'string' ? query.accountEmail.trim().toLowerCase() : '';
    if (rawAccId === 'unattributed') {
        clauses.push("account_id = '' AND account_email_lower = ''");
    } else if ((rawAccId && rawAccId !== 'all') || rawAccEmail) {
        const isEmailFormId = Boolean(rawAccId && rawAccId !== 'all' && rawAccId.includes('@'));
        const targetEmail = rawAccEmail || (isEmailFormId ? rawAccId.toLowerCase() : '');
        if (rawAccId && rawAccId !== 'all' && targetEmail) {
            if (isEmailFormId) {
                clauses.push('(account_id = ? OR account_email_lower = ?)');
                params.push(rawAccId, targetEmail);
            } else {
                // D02: Explicit non-empty account_id takes precedence over shared email
                clauses.push("(account_id = ? OR (account_id = '' AND account_email_lower = ?))");
                params.push(rawAccId, targetEmail);
            }
        } else if (targetEmail) {
            clauses.push('account_email_lower = ?');
            params.push(targetEmail);
        } else if (rawAccId && rawAccId !== 'all') {
            clauses.push('account_id = ?');
            params.push(rawAccId);
        }
    }
    if (typeof query.poolKey === 'string' && query.poolKey.trim()) {
        clauses.push('pool_key = ?');
        params.push(query.poolKey.trim().toLowerCase());
    }
    if (query.windowKind === '5h' || query.windowKind === 'weekly' || query.windowKind === 'daily') {
        clauses.push('window_kind = ?');
        params.push(query.windowKind);
    }
    if (typeof query.sinceResetSec === 'number' && Number.isFinite(query.sinceResetSec)) {
        clauses.push('cycle_reset_sec >= ?');
        params.push(Math.floor(query.sinceResetSec));
    }
    if (typeof query.sinceResetExclusiveSec === 'number' && Number.isFinite(query.sinceResetExclusiveSec)) {
        clauses.push('cycle_reset_sec > ?');
        params.push(Math.floor(query.sinceResetExclusiveSec));
    }
    if (typeof query.untilResetSec === 'number' && Number.isFinite(query.untilResetSec)) {
        clauses.push('cycle_reset_sec <= ?');
        params.push(Math.floor(query.untilResetSec));
    }
    if (typeof query.maxCycleStartSec === 'number' && Number.isFinite(query.maxCycleStartSec)) {
        clauses.push('cycle_start_sec < ?');
        params.push(Math.floor(query.maxCycleStartSec));
    }
    if (typeof query.maxObservedAtSec === 'number' && Number.isFinite(query.maxObservedAtSec)) {
        clauses.push('first_observed_at < ?');
        params.push(Math.floor(query.maxObservedAtSec));
    }
    if (typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)) {
        const cutoff = Math.floor(query.maxPeakObservedAtSec);
        if (options?.hasObservationsTable) {
            // P1-02: Keep cycles that have valid observations before `cutoff` even if a later observation updated peak_observed_at
            clauses.push('(peak_observed_at < ? OR EXISTS (SELECT 1 FROM quota_cycle_snapshot_observations obs WHERE obs.snapshot_key = quota_cycle_snapshots.snapshot_key AND obs.observed_at < ?))');
            params.push(cutoff, cutoff);
        } else {
            clauses.push('peak_observed_at < ?');
            params.push(cutoff);
        }
    }
    if (!options?.deferAsOfMinUsedCheck && typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0) {
        clauses.push('max_used_pct >= ?');
        params.push(query.minUsedPct);
    }
    // D25: Non-destructively exclude historically persisted contradictory or out-of-window rows before LIMIT
    clauses.push('cycle_reset_sec > cycle_start_sec');
    clauses.push('min_remaining_pct >= 0 AND min_remaining_pct <= 100 AND max_used_pct >= 0 AND max_used_pct <= 100');
    clauses.push('ABS((min_remaining_pct + max_used_pct) - 100) <= 0.15');
    clauses.push('peak_observed_at >= cycle_start_sec - 180 AND peak_observed_at <= cycle_reset_sec + 60');
    return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function getObservationSelectClause(conn: DatabaseSync): string {
    try {
        const cols = new Set(
            (conn.prepare('PRAGMA table_info(quota_cycle_snapshot_observations)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
        );
        if (cols.has('has_meta')) {
            return 'observed_at, remaining_pct, subscription_tier, environment_kind, environment_id, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta';
        }
    } catch {}
    return 'observed_at, remaining_pct, NULL AS subscription_tier, NULL AS environment_kind, NULL AS environment_id, NULL AS pool_display_name, NULL AS is_standalone, NULL AS included_subfamilies, NULL AS excluded_subfamilies, NULL AS cycle_start_sec, NULL AS cycle_reset_sec, 0 AS has_meta';
}

export function reconstructSnapshotAsOf(
    _conn: DatabaseSync,
    snap: QuotaCycleSnapshotRow,
    asOfCutoffSec: number | undefined,
    obsStmt: ReturnType<DatabaseSync['prepare']> | null,
): QuotaCycleSnapshotRow | null {
    if (asOfCutoffSec === undefined || !Number.isFinite(asOfCutoffSec)) return snap;
    const cutoff = Math.floor(asOfCutoffSec);
    if (snap.first_observed_at >= cutoff) return null;
    if (snap.peak_observed_at < cutoff && snap.last_observed_at < cutoff) {
        return snap;
    }
    if (!obsStmt) {
        return snap.peak_observed_at < cutoff ? snap : null;
    }
    const obsRows = obsStmt.all(snap.snapshot_key, cutoff) as Array<{
        observed_at?: unknown;
        remaining_pct?: unknown;
        subscription_tier?: unknown;
        environment_kind?: unknown;
        environment_id?: unknown;
        pool_display_name?: unknown;
        is_standalone?: unknown;
        included_subfamilies?: unknown;
        excluded_subfamilies?: unknown;
        cycle_start_sec?: unknown;
        cycle_reset_sec?: unknown;
        has_meta?: unknown;
    }>;
    if (obsRows.length === 0) {
        return snap.peak_observed_at < cutoff ? snap : null;
    }
    const parseArraySafe = (raw: unknown, fallback: string[]): string[] => {
        if (typeof raw !== 'string' || !raw) return fallback;
        try {
            const parsed = JSON.parse(raw) as unknown;
            return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : fallback;
        } catch {
            return fallback;
        }
    };
    let minRem = Number.POSITIVE_INFINITY;
    let peakAt = 0;
    let firstAt = Number.POSITIVE_INFINITY;
    let lastAt = 0;
    let latestRem = 100;
    let latestMetaObs: (typeof obsRows)[number] | null = null;
    for (const obs of obsRows) {
        const at = Number(obs.observed_at ?? 0);
        const rem = Number(obs.remaining_pct ?? 100);
        if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(rem) || rem < 0 || rem > 100) continue;
        if (at < firstAt) firstAt = at;
        if (at >= lastAt) {
            lastAt = at;
            latestRem = rem;
            latestMetaObs = obs;
        }
        if (rem < minRem - 0.000001) {
            minRem = rem;
            peakAt = at;
        }
    }
    let effectiveTier = snap.subscription_tier;
    let effectiveEnvKind = snap.environment_kind;
    let effectiveEnvId = snap.environment_id;
    let effectivePoolDisplayName = snap.pool_display_name;
    let effectiveIsStandalone = snap.is_standalone;
    let effectiveIncluded = snap.included_subfamilies;
    let effectiveExcluded = snap.excluded_subfamilies;
    let effectiveCycleStart = snap.cycle_start_sec;
    let effectiveCycleReset = snap.cycle_reset_sec;
    if (snap.last_observed_at >= cutoff && latestMetaObs) {
        if (Number(latestMetaObs.has_meta ?? 0) === 1) {
            effectiveTier = typeof latestMetaObs.subscription_tier === 'string' ? latestMetaObs.subscription_tier : '';
            if (latestMetaObs.environment_kind === 'ssh' || latestMetaObs.environment_kind === 'local') {
                effectiveEnvKind = latestMetaObs.environment_kind;
            }
            if (typeof latestMetaObs.environment_id === 'string' && latestMetaObs.environment_id) {
                effectiveEnvId = latestMetaObs.environment_id;
            }
            if (typeof latestMetaObs.pool_display_name === 'string' && latestMetaObs.pool_display_name) {
                effectivePoolDisplayName = latestMetaObs.pool_display_name;
            }
            if (latestMetaObs.is_standalone !== null && latestMetaObs.is_standalone !== undefined) {
                effectiveIsStandalone = Number(latestMetaObs.is_standalone) === 1;
            }
            effectiveIncluded = parseArraySafe(latestMetaObs.included_subfamilies, effectiveIncluded);
            effectiveExcluded = parseArraySafe(latestMetaObs.excluded_subfamilies, effectiveExcluded);
            const obsStart = Number(latestMetaObs.cycle_start_sec ?? 0);
            const obsReset = Number(latestMetaObs.cycle_reset_sec ?? 0);
            if (Number.isFinite(obsStart) && Number.isFinite(obsReset) && obsReset > obsStart) {
                effectiveCycleStart = obsStart;
                effectiveCycleReset = obsReset;
            }
        } else {
            // 历史未携带时间点元数据的观测在主行已被未来观测覆盖时，不能沿用截止点后的订阅档位
            effectiveTier = '';
        }
    }
    if (!Number.isFinite(minRem) || peakAt <= 0 || peakAt < effectiveCycleStart - 180 || peakAt > effectiveCycleReset + 60) {
        return null;
    }
    // H-68: Match write-side 4-decimal precision (roundPct4) so historical replay never drifts across thresholds.
    const maxUsed = Math.round((100 - minRem) * 10_000) / 10_000;
    return {
        ...snap,
        subscription_tier: effectiveTier,
        environment_kind: effectiveEnvKind,
        environment_id: effectiveEnvId,
        pool_display_name: effectivePoolDisplayName,
        is_standalone: effectiveIsStandalone,
        included_subfamilies: effectiveIncluded,
        excluded_subfamilies: effectiveExcluded,
        cycle_start_sec: effectiveCycleStart,
        cycle_reset_sec: effectiveCycleReset,
        min_remaining_pct: minRem,
        latest_remaining_pct: latestRem,
        max_used_pct: maxUsed,
        first_observed_at: Number.isFinite(firstAt) ? firstAt : snap.first_observed_at,
        last_observed_at: lastAt > 0 ? lastAt : snap.last_observed_at,
        peak_observed_at: peakAt,
        observation_count: obsRows.length,
    };
}

export function mapQuotaCycleSnapshotRow(row: Record<string, unknown>): QuotaCycleSnapshotRow {
    const parseStringArray = (raw: unknown): string[] => {
        if (typeof raw !== 'string' || !raw) return [];
        try {
            const parsed = JSON.parse(raw) as unknown;
            return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
        } catch {
            return [];
        }
    };
    return {
        snapshot_key: String(row.snapshot_key),
        account_id: String(row.account_id ?? ''),
        account_email: String(row.account_email ?? ''),
        account_email_lower: String(row.account_email_lower ?? ''),
        subscription_tier: String(row.subscription_tier ?? ''),
        environment_kind: String(row.environment_kind) === 'ssh' ? 'ssh' : 'local',
        environment_id: String(row.environment_id ?? 'local'),
        pool_key: String(row.pool_key),
        pool_display_name: String(row.pool_display_name ?? ''),
        is_standalone: Number(row.is_standalone ?? 0) === 1,
        included_subfamilies: parseStringArray(row.included_subfamilies),
        excluded_subfamilies: parseStringArray(row.excluded_subfamilies),
        window_kind: (row.window_kind === 'weekly' || row.window_kind === 'daily' ? row.window_kind : '5h'),
        cycle_start_sec: Number(row.cycle_start_sec ?? 0),
        cycle_reset_sec: Number(row.cycle_reset_sec ?? 0),
        cycle_bucket_sec: Number(row.cycle_bucket_sec ?? 0),
        min_remaining_pct: Number(row.min_remaining_pct ?? 100),
        latest_remaining_pct: Number(row.latest_remaining_pct ?? 100),
        max_used_pct: Number(row.max_used_pct ?? 0),
        first_observed_at: Number(row.first_observed_at ?? 0),
        last_observed_at: Number(row.last_observed_at ?? 0),
        peak_observed_at: Number(row.peak_observed_at ?? 0),
        observation_count: Number(row.observation_count ?? 1),
        source: String(row.source ?? 'live'),
    };
}

export function countQuotaCycleSnapshots(
    conn: DatabaseSync,
    query: QuotaCycleSnapshotQueryOptions = {},
    minUsedThreshold = 10,
): { totalSnapshotCount: number; filteredLowSampleCount: number } {
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (!hasSnapshots) return { totalSnapshotCount: 0, filteredLowSampleCount: 0 };
    const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
    const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
        ? Math.floor(query.maxPeakObservedAtSec)
        : undefined;
    const { whereSql, params } = buildQuotaCycleSnapshotFilter(
        { ...query, minUsedPct: undefined },
        { hasObservationsTable: hasObsTable }
    );
    if (cutoff === undefined || !hasObsTable) {
        const row = conn.prepare(
            `SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN max_used_pct < ? THEN 1 ELSE 0 END), 0) AS low_cnt FROM quota_cycle_snapshots ${whereSql}`
        ).get(minUsedThreshold, ...params) as { total_cnt?: unknown; low_cnt?: unknown } | undefined;
        return {
            totalSnapshotCount: Number(row?.total_cnt ?? 0),
            filteredLowSampleCount: Number(row?.low_cnt ?? 0),
        };
    }
    // Fast SQL count for rows entirely before cutoff, plus exact observation reconstruction only for straddling rows
    const directRow = conn.prepare(
        `SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN max_used_pct < ? THEN 1 ELSE 0 END), 0) AS low_cnt FROM quota_cycle_snapshots ${whereSql} AND peak_observed_at < ? AND last_observed_at < ?`
    ).get(minUsedThreshold, ...params, cutoff, cutoff) as { total_cnt?: unknown; low_cnt?: unknown } | undefined;
    let totalSnapshotCount = Number(directRow?.total_cnt ?? 0);
    let filteredLowSampleCount = Number(directRow?.low_cnt ?? 0);
    const obsStmt = conn.prepare(
        `SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`
    );
    const straddlingRows = conn.prepare(
        `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} AND (peak_observed_at >= ? OR last_observed_at >= ?)`
    ).all(...params, cutoff, cutoff) as Array<Record<string, unknown>>;
    for (const raw of straddlingRows) {
        const reconstructed = reconstructSnapshotAsOf(conn, mapQuotaCycleSnapshotRow(raw), cutoff, obsStmt);
        if (!reconstructed) continue;
        totalSnapshotCount += 1;
        if (reconstructed.max_used_pct < minUsedThreshold) {
            filteredLowSampleCount += 1;
        }
    }
    return { totalSnapshotCount, filteredLowSampleCount };
}

export function readQuotaCycleSnapshotRows(conn: DatabaseSync, query: QuotaCycleSnapshotQueryOptions = {}): QuotaCycleSnapshotRow[] {
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (!hasSnapshots) return [];
    const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
    const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
        ? Math.floor(query.maxPeakObservedAtSec)
        : undefined;
    const minUsed = typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0
        ? query.minUsedPct
        : 0;
    const { whereSql, params } = buildQuotaCycleSnapshotFilter(query, {
        hasObservationsTable: hasObsTable,
        deferAsOfMinUsedCheck: cutoff !== undefined && hasObsTable && minUsed > 0,
    });
    const obsStmt = cutoff !== undefined && hasObsTable
        ? conn.prepare(`SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`)
        : null;
    const limit = typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
        ? Math.min(5000, Math.floor(query.limit))
        : 1000;
    // Query newest cycles first (DESC LIMIT) then re-sort ASC so long-running ledgers never truncate latest cycles.
    // H-75: When cutoff + post-filter minUsed is active, page via cursor until `limit` matching rows are collected
    // so unfiltered rows above the cutoff never evict valid cycles below `limit`.
    const rows: QuotaCycleSnapshotRow[] = [];
    if (cutoff !== undefined && hasObsTable && minUsed > 0) {
        const pageSize = Math.min(500, Math.max(limit * 2, 100));
        const baseWhere = whereSql ? `${whereSql} AND` : 'WHERE';
        const pageSql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${baseWhere} (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?)))) ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
        const firstPageSql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
        const firstStmt = conn.prepare(firstPageSql);
        const pageStmt = conn.prepare(pageSql);
        let cursor: { resetSec: number; poolKey: string; snapshotKey: string } | null = null;
        while (rows.length < limit) {
            const batch = (cursor === null
                ? firstStmt.all(...params, pageSize)
                : pageStmt.all(...params, cursor.resetSec, cursor.resetSec, cursor.poolKey, cursor.poolKey, cursor.snapshotKey, pageSize)
            ) as Array<Record<string, unknown>>;
            if (batch.length === 0) break;
            for (const rawRow of batch) {
                const snap = mapQuotaCycleSnapshotRow(rawRow);
                const effective = reconstructSnapshotAsOf(conn, snap, cutoff, obsStmt);
                if (!effective) continue;
                if (effective.max_used_pct < minUsed) continue;
                rows.push(effective);
                if (rows.length >= limit) break;
            }
            if (batch.length < pageSize) break;
            const last = mapQuotaCycleSnapshotRow(batch[batch.length - 1]!);
            cursor = { resetSec: last.cycle_reset_sec, poolKey: last.pool_key, snapshotKey: last.snapshot_key };
        }
    } else {
        const sql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
        const rawRows = (conn.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>).map(mapQuotaCycleSnapshotRow);
        for (const snap of rawRows) {
            const effective = reconstructSnapshotAsOf(conn, snap, cutoff, obsStmt);
            if (!effective) continue;
            if (minUsed > 0 && effective.max_used_pct < minUsed) continue;
            rows.push(effective);
        }
    }
    rows.sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec || a.pool_key.localeCompare(b.pool_key) || a.snapshot_key.localeCompare(b.snapshot_key));
    return rows;
}

// D07: Cursor-paginated quota snapshot reader for Insights reports.
// Pre-screens snapshots for matching in-cutoff events before applying the 5,000-row result budget so thousands
// of eventless cycles from other accounts or web-only usage never evict earlier valid cycles.
export function readQuotaCycleSnapshotsForInsights(
    conn: DatabaseSync,
    query: QuotaCycleSnapshotQueryOptions,
    asOfExclusiveSec: number,
    useIndex: boolean,
    identityPairs: Iterable<readonly [string, string]> | undefined,
): QuotaCycleSnapshotRow[] {
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (!hasSnapshots) return [];
    const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
    const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
        ? Math.floor(query.maxPeakObservedAtSec)
        : undefined;
    const minUsed = typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0
        ? query.minUsedPct
        : 0;
    const { whereSql, params } = buildQuotaCycleSnapshotFilter(query, {
        hasObservationsTable: hasObsTable,
        deferAsOfMinUsedCheck: cutoff !== undefined && hasObsTable && minUsed > 0,
    });
    const obsStmt = cutoff !== undefined && hasObsTable
        ? conn.prepare(`SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`)
        : null;
    const maxMatchedRows = typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
        ? Math.min(5000, Math.floor(query.limit))
        : 5000;
    const pageSize = 2000;
    const cols = 'snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source';
    const firstPageSql = `SELECT ${cols} FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
    const nextPageWhere = whereSql
        ? `${whereSql} AND (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?))))`
        : 'WHERE (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?))))';
    const nextPageSql = `SELECT ${cols} FROM quota_cycle_snapshots ${nextPageWhere} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
    const firstStmt = conn.prepare(firstPageSql);
    const nextStmt = conn.prepare(nextPageSql);

    // Build unambiguous 1:1 identity lookup from preloaded event_index pairs so E03 ID-only/email-only rows match
    const emailToIds = new Map<string, Set<string>>();
    const idToEmails = new Map<string, Set<string>>();
    if (identityPairs) {
        for (const [aid, aem] of identityPairs) {
            const ids = emailToIds.get(aem) ?? new Set<string>();
            ids.add(aid);
            emailToIds.set(aem, ids);
            const ems = idToEmails.get(aid) ?? new Set<string>();
            ems.add(aem);
            idToEmails.set(aid, ems);
        }
    }

    const evSrc = resolveActiveEventsSource(conn);
    const evBaseCond = evSrc.nonSyntheticActiveCond();
    const evBaseCondE = evSrc.nonSyntheticActiveCond('e');
    const hasEmptyAccountIdEvents = useIndex
        ? Boolean(
            conn.prepare(
                `SELECT 1 AS ok FROM ${evSrc.table} WHERE ${evBaseCond} AND account_id = '' AND timestamp < ? LIMIT 1`
            ).get(asOfExclusiveSec)?.ok
        )
        : false;
    const batchProbeById = useIndex
        ? conn.prepare(
            `SELECT CAST(json_extract(c.value, '$[0]') AS INTEGER) AS idx FROM json_each(?) c WHERE EXISTS (SELECT 1 FROM ${evSrc.table} e WHERE ${evBaseCondE} AND e.account_id = json_extract(c.value, '$[3]') AND e.timestamp >= json_extract(c.value, '$[1]') AND e.timestamp <= json_extract(c.value, '$[2]') AND e.timestamp < ?)`
        )
        : null;
    const batchProbeLegacyEmptyIdByEmail = useIndex && hasEmptyAccountIdEvents
        ? conn.prepare(
            `SELECT CAST(json_extract(c.value, '$[0]') AS INTEGER) AS idx FROM json_each(?) c WHERE EXISTS (SELECT 1 FROM ${evSrc.table} e WHERE ${evBaseCondE} AND e.account_id = '' AND e.account_email_lower = json_extract(c.value, '$[3]') AND e.timestamp >= json_extract(c.value, '$[1]') AND e.timestamp <= json_extract(c.value, '$[2]') AND e.timestamp < ?)`
        )
        : null;
    const batchProbeByEmail = useIndex
        ? conn.prepare(
            `SELECT CAST(json_extract(c.value, '$[0]') AS INTEGER) AS idx FROM json_each(?) c WHERE EXISTS (SELECT 1 FROM ${evSrc.table} e WHERE ${evBaseCondE} AND e.account_email_lower = json_extract(c.value, '$[3]') AND e.timestamp >= json_extract(c.value, '$[1]') AND e.timestamp <= json_extract(c.value, '$[2]') AND e.timestamp < ?)`
        )
        : null;
    const batchProbeAnon = useIndex && hasEmptyAccountIdEvents
        ? conn.prepare(
            `SELECT CAST(json_extract(c.value, '$[0]') AS INTEGER) AS idx FROM json_each(?) c WHERE EXISTS (SELECT 1 FROM ${evSrc.table} e WHERE ${evBaseCondE} AND e.account_id = '' AND e.account_email_lower = '' AND e.timestamp >= json_extract(c.value, '$[1]') AND e.timestamp <= json_extract(c.value, '$[2]') AND e.timestamp < ?)`
        )
        : null;
    const batchProbeFallbackTime = !useIndex
        ? conn.prepare(
            `SELECT CAST(json_extract(c.value, '$[0]') AS INTEGER) AS idx FROM json_each(?) c WHERE EXISTS (SELECT 1 FROM events e WHERE e.timestamp >= json_extract(c.value, '$[1]') AND e.timestamp <= json_extract(c.value, '$[2]') AND e.timestamp < ?)`
        )
        : null;

    const collectBatchMatches = (
        stmt: ReturnType<DatabaseSync['prepare']> | null,
        batch: unknown[],
        matchedIdx: Set<number>,
    ): void => {
        if (!stmt || batch.length === 0) return;
        const hitRows = stmt.all(JSON.stringify(batch), asOfExclusiveSec) as Array<{ idx?: unknown }>;
        for (const row of hitRows) {
            matchedIdx.add(Number(row.idx));
        }
    };

    const matched: QuotaCycleSnapshotRow[] = [];
    let cursor: { reset: number; pool: string; key: string } | null = null;
    while (matched.length < maxMatchedRows) {
        const rawPage = (cursor === null
            ? firstStmt.all(...params, pageSize)
            : nextStmt.all(...params, cursor.reset, cursor.reset, cursor.pool, cursor.pool, cursor.key, pageSize)
        ) as Array<Record<string, unknown>>;
        if (rawPage.length === 0) break;

        const candidates: QuotaCycleSnapshotRow[] = [];
        const idBatch: Array<[number, number, number, string]> = [];
        const dualFallbackCandidates: Array<[number, number, number, string]> = [];
        const emailBatch: Array<[number, number, number, string]> = [];
        const anonBatch: Array<[number, number, number]> = [];
        const fallbackBatch: Array<[number, number, number]> = [];

        for (const rawRow of rawPage) {
            const mapped = mapQuotaCycleSnapshotRow(rawRow);
            const snap = reconstructSnapshotAsOf(conn, mapped, cutoff, obsStmt);
            if (!snap) continue;
            if (minUsed > 0 && snap.max_used_pct < minUsed) continue;
            const winStart = snap.cycle_start_sec - 60;
            const winEnd = Math.min(snap.cycle_reset_sec, snap.peak_observed_at + 120);
            if (winEnd < winStart) continue;
            const idx = candidates.length;
            candidates.push(snap);
            if (!useIndex) {
                fallbackBatch.push([idx, winStart, winEnd]);
                continue;
            }
            let aid = snap.account_id.trim();
            let aem = snap.account_email_lower.trim().toLowerCase();
            const emailConflict = Boolean(aem && (emailToIds.get(aem)?.size ?? 0) > 1);
            if (!aid && aem && !emailConflict) {
                const ids = emailToIds.get(aem);
                if (ids && ids.size === 1) aid = [...ids][0]!;
            }
            if (aid && !aem) {
                const ems = idToEmails.get(aid);
                if (ems && ems.size === 1) {
                    const onlyEm = [...ems][0]!;
                    if ((emailToIds.get(onlyEm)?.size ?? 0) <= 1) aem = onlyEm;
                }
            }
            if (aid && aem && !emailConflict) {
                idBatch.push([idx, winStart, winEnd, aid]);
                if (hasEmptyAccountIdEvents) {
                    dualFallbackCandidates.push([idx, winStart, winEnd, aem]);
                }
            } else if (aid) {
                idBatch.push([idx, winStart, winEnd, aid]);
            } else if (aem) {
                emailBatch.push([idx, winStart, winEnd, aem]);
            } else if (hasEmptyAccountIdEvents) {
                anonBatch.push([idx, winStart, winEnd]);
            }
        }

        const matchedIdx = new Set<number>();
        if (!useIndex) {
            collectBatchMatches(batchProbeFallbackTime, fallbackBatch, matchedIdx);
        } else {
            collectBatchMatches(batchProbeById, idBatch, matchedIdx);
            if (hasEmptyAccountIdEvents && dualFallbackCandidates.length > 0) {
                const missedDual = dualFallbackCandidates.filter(([idx]) => !matchedIdx.has(idx));
                collectBatchMatches(batchProbeLegacyEmptyIdByEmail, missedDual, matchedIdx);
            }
            collectBatchMatches(batchProbeByEmail, emailBatch, matchedIdx);
            if (hasEmptyAccountIdEvents) {
                collectBatchMatches(batchProbeAnon, anonBatch, matchedIdx);
            }
        }

        for (let i = 0; i < candidates.length; i++) {
            if (!matchedIdx.has(i)) continue;
            matched.push(candidates[i]!);
            if (matched.length >= maxMatchedRows) break;
        }
        if (matched.length >= maxMatchedRows || rawPage.length < pageSize) break;
        const last = rawPage[rawPage.length - 1]!;
        cursor = {
            reset: Number(last.cycle_reset_sec ?? 0),
            pool: String(last.pool_key ?? ''),
            key: String(last.snapshot_key ?? ''),
        };
    }
    matched.sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec || a.pool_key.localeCompare(b.pool_key) || a.snapshot_key.localeCompare(b.snapshot_key));
    return matched;
}
