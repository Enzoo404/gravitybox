import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
    normalizeEventEnvironment,
    type LedgerEvent,
} from '../usage-types.js';
import { buildPinnedRevisionCte, hasEventSeqColumns } from './ledger-storage.js';
import { hasV3EventsTable, resolveActiveEventsSource } from './ledger-schema-v3.js';

const SESSION_UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;

/**
 * Single source of truth for canonical session base key (shared by SQLite ORDER BY and JS accumulators).
 */
export function resolveCanonicalSessionBaseKey(ev: {
    trajectory_id?: unknown;
    db_file?: unknown;
    source_id?: unknown;
}): string | null {
    const tid = typeof ev.trajectory_id === 'string' ? ev.trajectory_id.trim().toLowerCase() : '';
    if (tid) return `traj:${tid}`;
    const dbLower = typeof ev.db_file === 'string' ? ev.db_file.trim().toLowerCase() : '';
    if (dbLower === 'token_usage_archive.db') return null;
    const uuidMatch = dbLower.match(SESSION_UUID_DB_RE);
    if (uuidMatch?.[1]) return `local:${uuidMatch[1]}`;
    const src = typeof ev.source_id === 'string' ? ev.source_id.trim() : '';
    if (src) return `src:${src}`;
    return null;
}

/**
 * Single source of truth for streaming session group key: `${envScope}\0${baseKey}` (or `''` for untracked).
 * Delegates SSH normalization to `normalizeEventEnvironment` so legacy label-only SSH rows and newer id-bearing
 * SSH rows share the exact same SQLite ORDER BY & JS grouping key.
 */
export function resolveCanonicalSessionGroupKey(ev: {
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    trajectory_id?: unknown;
    source_id?: unknown;
    db_file?: unknown;
}): string {
    const baseKey = resolveCanonicalSessionBaseKey(ev);
    if (!baseKey) return '';
    const rawEnvId = typeof ev.env_id === 'string' ? ev.env_id.trim() : '';
    const rawEnvLabel = typeof ev.env_label === 'string' ? ev.env_label.trim() : '';
    const isSsh = String(ev.env_kind ?? '') === 'ssh' || rawEnvId.startsWith('ssh:');
    const normalizedEnv = isSsh
        ? normalizeEventEnvironment({
            environment_kind: 'ssh',
            environment_id: rawEnvId,
            environment_label: rawEnvLabel,
        })
        : { kind: 'local' as const, id: 'local', label: '' };
    const envScope = normalizedEnv.kind === 'ssh' ? `ssh:${normalizedEnv.id || 'remote'}` : 'local';
    return `${envScope}\0${baseKey}`;
}

/**
 * Canonical account+environment scoped session key matching `resolveScopedSessionKey` bit-for-bit,
 * used by SQLite `gb_scoped_session_key` for cold-start pre-window INTERSECT parity.
 */
export function resolveCanonicalScopedSessionKey(ev: {
    account_id?: unknown;
    account_email_lower?: unknown;
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    trajectory_id?: unknown;
    source_id?: unknown;
    db_file?: unknown;
}): string {
    const groupKey = resolveCanonicalSessionGroupKey(ev);
    if (!groupKey) return '';
    const rawId = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
    const rawEmail = typeof ev.account_email_lower === 'string' ? ev.account_email_lower.trim().toLowerCase() : '';
    const accScope = rawId
        ? `id:${rawId}`
        : rawEmail
            ? `email:${rawEmail}`
            : 'anon';
    return `${accScope}\0${groupKey}`;
}

/**
 * Register deterministic SQLite scalar function `gb_session_group_key(env_kind, env_id, env_label, trajectory_id, source_id, db_file)`
 * so SQL ORDER BY grouping matches JS session key folding & priority bit-for-bit.
 * Uses JSON.stringify to eliminate embedded NUL bytes so node:sqlite never C-string-truncates the returned key.
 */
export function registerSessionGroupKeyFunction(conn: DatabaseSync): void {
    conn.function(
        'gb_session_group_key',
        { deterministic: true },
        (envKind: unknown, envId: unknown, envLabel: unknown, trajectoryId: unknown, sourceId: unknown, dbFile: unknown): string => {
            const key = resolveCanonicalSessionGroupKey({
                env_kind: envKind,
                env_id: envId,
                env_label: envLabel,
                trajectory_id: trajectoryId,
                source_id: sourceId,
                db_file: dbFile,
            });
            return key ? JSON.stringify(key) : '';
        },
    );
}

/**
 * Register deterministic SQLite scalar function `gb_scoped_session_key(...)` for canonical cold-start INTERSECT queries.
 * Uses JSON.stringify so embedded NUL separators survive node:sqlite result/column round-trips losslessly.
 */
export function registerScopedSessionKeyFunction(conn: DatabaseSync): void {
    conn.function(
        'gb_scoped_session_key',
        { deterministic: true },
        (
            accountId: unknown,
            accountEmailLower: unknown,
            envKind: unknown,
            envId: unknown,
            envLabel: unknown,
            trajectoryId: unknown,
            sourceId: unknown,
            dbFile: unknown,
        ): string => {
            const key = resolveCanonicalScopedSessionKey({
                account_id: accountId,
                account_email_lower: accountEmailLower,
                env_kind: envKind,
                env_id: envId,
                env_label: envLabel,
                trajectory_id: trajectoryId,
                source_id: sourceId,
                db_file: dbFile,
            });
            return key ? JSON.stringify(key) : '';
        },
    );
}

/**
 * Collect emails that belong to more than one distinct explicit non-email account_id across events & known accounts.
 * Used by in-memory small-ledger paths to guarantee parity with SQLite D02 account isolation.
 */
export function collectConflictingEmailsFromEvents(
    events: ReadonlyArray<{ account_id?: string | null; account_email?: string | null }>,
    knownAccounts?: ReadonlyArray<{ id: string; email?: string | null }>,
): Set<string> {
    const emailToIds = new Map<string, Set<string>>();
    const record = (rawId: unknown, rawEmail: unknown) => {
        const aid = typeof rawId === 'string' ? rawId.trim() : '';
        const em = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
        if (!aid || !em || aid === 'all' || aid === 'unattributed' || aid.includes('@')) return;
        let set = emailToIds.get(em);
        if (!set) {
            set = new Set<string>();
            emailToIds.set(em, set);
        }
        set.add(aid);
    };
    if (knownAccounts) {
        for (const acc of knownAccounts) record(acc.id, acc.email);
    }
    for (const ev of events) {
        record(ev.account_id, ev.account_email);
    }
    const conflicting = new Set<string>();
    for (const [em, ids] of emailToIds.entries()) {
        if (ids.size > 1) conflicting.add(em);
    }
    return conflicting;
}

export function normalizePinnedKnownAccounts(
    accounts?: ReadonlyArray<{ id: string; email?: string | null }>,
): Array<{ id: string; email: string }> {
    if (!accounts || accounts.length === 0) return [];
    const byId = new Map<string, string>();
    for (const acc of accounts) {
        const id = typeof acc.id === 'string' ? acc.id.trim() : '';
        const email = typeof acc.email === 'string' ? acc.email.trim() : '';
        if (!id || !email) continue;
        byId.set(id, email);
    }
    return [...byId.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]) || a[1].toLowerCase().localeCompare(b[1].toLowerCase()))
        .map(([id, email]) => ({ id, email }));
}

export function normalizeQuotaIdentityPairs(
    pairs?: ReadonlyArray<readonly [string, string]>,
): Array<[string, string]> {
    if (!pairs || pairs.length === 0) return [];
    const seen = new Set<string>();
    const out: Array<[string, string]> = [];
    for (const [rawId, rawEmail] of pairs) {
        const aid = typeof rawId === 'string' ? rawId.trim() : '';
        const em = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
        if (!aid || !em || aid === 'all' || aid === 'unattributed' || aid.includes('@')) continue;
        const key = `${aid}\0${em}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([aid, em]);
    }
    out.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    return out;
}

export function computePinnedIdentityDigest(
    pinnedKnownAccounts: ReadonlyArray<{ id: string; email?: string | null }>,
    pinnedQuotaIdentityPairs: ReadonlyArray<readonly [string, string]>,
): string {
    const normAccounts = normalizePinnedKnownAccounts(pinnedKnownAccounts)
        .map(acc => [acc.id, acc.email.toLowerCase()]);
    const normQuota = normalizeQuotaIdentityPairs(pinnedQuotaIdentityPairs);
    return createHash('sha256')
        .update(JSON.stringify([normAccounts, normQuota]))
        .digest('hex')
        .slice(0, 16);
}

export function collectQuotaIdentityPairs(conn: DatabaseSync): Array<[string, string]> {
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (!hasSnapshots) return [];
    const pairs: Array<[string, string]> = [];
    for (const row of conn.prepare(
        "SELECT DISTINCT account_id, account_email_lower FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower <> ''"
    ).all() as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
        const em = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
        if (aid && em && aid !== 'all' && aid !== 'unattributed' && !aid.includes('@')) {
            pairs.push([aid, em]);
        }
    }
    return normalizeQuotaIdentityPairs(pairs);
}

/**
 * 统一检查邮箱是否在多个显式 `account_id` 之间共享（含索引路径、主表/固定修订降级路径、配额快照、请求账号 ID 与已知账号清单）。
 * 保证索引就绪与索引回填/降级期间、以及单账号/全账户固定修订快照期间冲突判定严格一致。
 */
export function isEmailSharedAcrossMultipleIds(
    conn: DatabaseSync,
    emailLower: string,
    options?: {
        requestedAccountId?: string;
        asOfExclusiveSec?: number;
        useIndex?: boolean;
        maxRevision?: number;
        knownAccounts?: ReadonlyArray<{ id: string; email?: string | null }>;
        pinnedQuotaIdentityPairs?: ReadonlyArray<readonly [string, string]>;
    },
): boolean {
    const cleanEmail = typeof emailLower === 'string' ? emailLower.trim().toLowerCase() : '';
    if (!cleanEmail) return false;
    const distinctIds = new Set<string>();
    const addId = (raw: unknown) => {
        const aid = typeof raw === 'string' ? raw.trim() : '';
        if (aid && aid !== 'all' && aid !== 'unattributed' && !aid.includes('@')) {
            distinctIds.add(aid);
        }
    };
    // R3-P0-1: Seed the caller's explicit requested account_id so an unrecorded configured account A
    // never inherits email-only history when the ledger already attributes that email to another explicit ID B.
    addId(options?.requestedAccountId);
    if (options?.knownAccounts) {
        for (const acc of options.knownAccounts) {
            if (typeof acc.email === 'string' && acc.email.trim().toLowerCase() === cleanEmail) {
                addId(acc.id);
                if (distinctIds.size > 1) return true;
            }
        }
    }
    const asOf = typeof options?.asOfExclusiveSec === 'number' && Number.isFinite(options.asOfExclusiveSec)
        ? options.asOfExclusiveSec
        : null;
    const maxRev = typeof options?.maxRevision === 'number' && Number.isSafeInteger(options.maxRevision) && options.maxRevision >= 0
        ? options.maxRevision
        : null;
    if (maxRev !== null && options?.useIndex && hasV3EventsTable(conn) && hasEventSeqColumns(conn)) {
        const src = resolveActiveEventsSource(conn);
        const baseCond = src.nonSyntheticActiveCond();
        const sql = asOf !== null
            ? `SELECT DISTINCT account_id FROM ${src.table} WHERE ${baseCond} AND updated_seq <= ? AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower = ? LIMIT 2`
            : `SELECT DISTINCT account_id FROM ${src.table} WHERE ${baseCond} AND updated_seq <= ? AND account_id <> '' AND account_email_lower = ? LIMIT 2`;
        const rows = (asOf !== null
            ? conn.prepare(sql).all(maxRev, asOf, cleanEmail)
            : conn.prepare(sql).all(maxRev, cleanEmail)) as Array<{ account_id?: unknown }>;
        for (const row of rows) addId(row.account_id);
        if (distinctIds.size > 1) return true;
    } else if (maxRev !== null) {
        // When evaluating against a pinned historical revision, derive event identity conflicts strictly from that revision
        // AND still combine with pinned/as-of quota snapshot identities below so pre- and post-append drill-downs stay identical.
        const hasRevisions = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
        if (hasRevisions) {
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const hasAliasSeq = hasAliases && Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_alias_sequences'").get()?.ok);
            const aliasFilter = !hasAliases
                ? ''
                : hasAliasSeq
                    ? 'AND NOT EXISTS(SELECT 1 FROM event_aliases a LEFT JOIN event_alias_sequences seq ON seq.legacy_key=a.legacy_key WHERE a.legacy_key=r.event_key AND COALESCE(seq.created_seq,0)<=?)'
                    : 'AND NOT EXISTS(SELECT 1 FROM event_aliases a WHERE a.legacy_key=r.event_key)';
            const tsFilter = asOf !== null ? 'AND r.timestamp > 0 AND r.timestamp < ?' : '';
            const pinnedCte = buildPinnedRevisionCte(conn, maxRev);
            const sql = `
                ${pinnedCte.cteSql}
                SELECT DISTINCT trim(COALESCE(json_extract(r.payload, '$.account_id'), '')) AS account_id
                FROM _pinned_revs r
                WHERE 1=1
                  ${aliasFilter}
                  ${tsFilter}
                  AND COALESCE(json_extract(r.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                  AND trim(COALESCE(json_extract(r.payload, '$.account_id'), '')) <> ''
                  AND lower(trim(COALESCE(json_extract(r.payload, '$.account_email'), ''))) = ?
                LIMIT 2
            `;
            const params: Array<string | number> = [
                ...pinnedCte.cteParams,
                ...(hasAliasSeq ? [maxRev] : []),
                ...(asOf !== null ? [asOf] : []),
                cleanEmail,
            ];
            for (const row of conn.prepare(sql).all(...params) as Array<{ account_id?: unknown }>) {
                addId(row.account_id);
                if (distinctIds.size > 1) return true;
            }
        }
    } else if (options?.useIndex || hasV3EventsTable(conn)) {
        const src = resolveActiveEventsSource(conn);
        const baseCond = src.nonSyntheticActiveCond();
        const sql = asOf !== null
            ? `SELECT DISTINCT account_id FROM ${src.table} WHERE ${baseCond} AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower = ? LIMIT 2`
            : `SELECT DISTINCT account_id FROM ${src.table} WHERE ${baseCond} AND account_id <> '' AND account_email_lower = ? LIMIT 2`;
        const rows = (asOf !== null
            ? conn.prepare(sql).all(asOf, cleanEmail)
            : conn.prepare(sql).all(cleanEmail)) as Array<{ account_id?: unknown }>;
        for (const row of rows) addId(row.account_id);
        if (distinctIds.size > 1) return true;
    } else {
        const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
        if (hasEvents) {
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const aliasJoin = hasAliases ? 'LEFT JOIN event_aliases a ON a.legacy_key = e.event_key' : '';
            const aliasCond = hasAliases ? 'a.legacy_key IS NULL AND ' : '';
            const tsCond = asOf !== null ? 'e.timestamp > 0 AND e.timestamp < ? AND ' : '';
            const sql = `
                SELECT DISTINCT trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) AS account_id
                FROM events e
                ${aliasJoin}
                WHERE ${aliasCond}${tsCond}
                  COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                  AND trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) <> ''
                  AND lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) = ?
                LIMIT 2
            `;
            const rows = (asOf !== null
                ? conn.prepare(sql).all(asOf, cleanEmail)
                : conn.prepare(sql).all(cleanEmail)) as Array<{ account_id?: unknown }>;
            for (const row of rows) addId(row.account_id);
            if (distinctIds.size > 1) return true;
        }
    }
    if (options?.pinnedQuotaIdentityPairs) {
        for (const [aid, em] of options.pinnedQuotaIdentityPairs) {
            if (em === cleanEmail) {
                addId(aid);
                if (distinctIds.size > 1) return true;
            }
        }
        return distinctIds.size > 1;
    }
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (hasSnapshots) {
        const snapRows = (asOf !== null
            ? conn.prepare(
                "SELECT DISTINCT account_id FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower = ? AND first_observed_at < ? LIMIT 2"
            ).all(cleanEmail, asOf)
            : conn.prepare(
                "SELECT DISTINCT account_id FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower = ? LIMIT 2"
            ).all(cleanEmail)) as Array<{ account_id?: unknown }>;
        for (const row of snapRows) {
            addId(row.account_id);
            if (distinctIds.size > 1) return true;
        }
    }
    return distinctIds.size > 1;
}

/**
 * D02 统一账号归属匹配：显式非空 `account_id` 优先，仅当 `account_id` 为空且 `effectiveTargetEmail` 非空时回填历史邮箱行。
 */
export function matchesUsageAccountFilter(
    eventAccountId: string | undefined | null,
    eventEmailLower: string,
    selectedAccountId: string,
    effectiveTargetEmail: string,
): boolean {
    if (selectedAccountId === 'all') return true;
    const aid = typeof eventAccountId === 'string' ? eventAccountId.trim() : '';
    if (selectedAccountId === 'unattributed') {
        return !aid && !eventEmailLower;
    }
    const isEmailFormFilter = selectedAccountId.includes('@');
    if (aid && aid === selectedAccountId) return true;
    if (aid && !isEmailFormFilter) return false;
    const target = effectiveTargetEmail || (isEmailFormFilter ? selectedAccountId.toLowerCase() : '');
    return Boolean(target && eventEmailLower && eventEmailLower === target);
}

export function isCompatibleLegacyEventMatch(
    a: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'alias_environment_ids' | 'trajectory_id' | 'execution'>,
    b: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'alias_environment_ids' | 'trajectory_id' | 'execution'>,
): boolean {
    const dbA = typeof a.db_file === 'string' ? a.db_file.trim() : '';
    const dbB = typeof b.db_file === 'string' ? b.db_file.trim() : '';
    if (dbA && dbB && dbA !== dbB) return false;

    const tsA = typeof a.timestamp_seconds === 'number' && Number.isFinite(a.timestamp_seconds) ? a.timestamp_seconds : 0;
    const tsB = typeof b.timestamp_seconds === 'number' && Number.isFinite(b.timestamp_seconds) ? b.timestamp_seconds : 0;
    if (tsA > 0 && tsB > 0 && tsA !== tsB) return false;

    const confA = a.account_confidence;
    const confB = b.account_confidence;
    const isFirmAccount = (conf: LedgerEvent['account_confidence']) =>
        conf !== 'inferred' && conf !== 'unknown' && conf !== 'legacy';
    const firmA = isFirmAccount(confA);
    const firmB = isFirmAccount(confB);

    const accIdA = typeof a.account_id === 'string' ? a.account_id.trim() : '';
    const accIdB = typeof b.account_id === 'string' ? b.account_id.trim() : '';
    if (firmA && firmB && accIdA && accIdB && accIdA !== accIdB) return false;

    const emailA = typeof a.account_email === 'string' ? a.account_email.trim().toLowerCase() : '';
    const emailB = typeof b.account_email === 'string' ? b.account_email.trim().toLowerCase() : '';
    if (firmA && firmB && emailA && emailB && emailA !== emailB) return false;

    const envA = typeof a.environment_id === 'string' ? a.environment_id.trim() : '';
    const envB = typeof b.environment_id === 'string' ? b.environment_id.trim() : '';
    if (envA && envB && envA !== envB) {
        const aliasMatchA = Array.isArray(a.alias_environment_ids) && a.alias_environment_ids.includes(envB);
        const aliasMatchB = Array.isArray(b.alias_environment_ids) && b.alias_environment_ids.includes(envA);
        if (!aliasMatchA && !aliasMatchB) return false;
    }

    const trajA = typeof a.trajectory_id === 'string' ? a.trajectory_id.trim() : '';
    const trajB = typeof b.trajectory_id === 'string' ? b.trajectory_id.trim() : '';
    if (trajA && trajB && trajA !== trajB) return false;

    const execA = typeof a.execution === 'string' ? a.execution.trim() : '';
    const execB = typeof b.execution === 'string' ? b.execution.trim() : '';
    if (execA && execB && execA !== execB) return false;

    return true;
}
