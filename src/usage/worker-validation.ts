import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LedgerEvent } from '../usage-ledger.js';
import { isOwnedByCurrentUser } from '../platform/index.js';
import {
    bumpAggregateModelCatalogEpoch,
    safeRollback,
} from '../usage-aggregate.js';
import { syncRateLocksJsonMirrorBounded } from '../usage-revalue.js';
import {
    OBSERVED_SOURCE_RANK,
    registerObservedIdeModels,
    resetAndRegisterRemoteModelMetadata,
    type ObservedIdeModelEntry,
} from '../model-catalog.js';
import { PRICING_METADATA } from '../pricing.js';
import { normalizeThinkingEffort } from '../model-identity.js';
import type { LocalSourceReceipt, SyncReceipt } from '../usage-types.js';
import { compareFeedFreshness } from '../usage-pricing.js';
import { bt } from '../i18n.js';
import {
    EVENT_ALIAS_SEQUENCES_COMPACT_TABLE_SQL,
    STORAGE_COMPACTION_VERSION,
} from './ledger-storage.js';
import {
    LEDGER_SCHEMA_VERSION_V3,
    createV3BaseTables,
    createV3IndexesAndTriggers,
} from './ledger-schema-v3.js';

function isValidOptionalDuration(value: unknown): boolean {
    return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400);
}

export function validLedgerEvent(event: unknown): event is LedgerEvent {
    if (!event || typeof event !== 'object')
        return false;
    const row = event as LedgerEvent;
    return typeof row.event_key === 'string' && row.event_key.length > 0 && typeof row.model === 'string'
        && ['input_tokens', 'output_tokens', 'cached_tokens', 'total_tokens', 'timestamp_seconds'].every(key => {
            const value = row[key as keyof LedgerEvent];
            return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
        }) && (row.cache_write_tokens === undefined || Number.isSafeInteger(row.cache_write_tokens) && row.cache_write_tokens >= 0)
        && (row.thinking_effort === undefined || normalizeThinkingEffort(row.thinking_effort) !== undefined)
        && isValidOptionalDuration(row.streaming_duration_seconds)
        && isValidOptionalDuration(row.ttft_seconds)
        && (row.turn_index === undefined || (typeof row.turn_index === 'number' && Number.isSafeInteger(row.turn_index) && row.turn_index > 0))
        && isValidOptionalDuration(row.turn_active_seconds)
        && (row.turn_tool_calls === undefined || (typeof row.turn_tool_calls === 'number' && Number.isSafeInteger(row.turn_tool_calls) && row.turn_tool_calls >= 0))
        && (row.alias_environment_ids === undefined || (Array.isArray(row.alias_environment_ids) && row.alias_environment_ids.length <= 16 && row.alias_environment_ids.every(id => typeof id === 'string' && id.trim().length > 0)))
        && row.total_tokens === row.input_tokens + row.output_tokens + row.cached_tokens + (row.cache_write_tokens ?? 0);
}

export function validSyncReceipt(item: unknown): item is SyncReceipt {
    if (!item || typeof item !== 'object')
        return false;
    const r = item as SyncReceipt;
    return typeof r.source_id === 'string' && r.source_id.length > 0
        && typeof r.environment_id === 'string' && r.environment_id.length > 0
        && typeof r.cursor_offset === 'number' && Number.isSafeInteger(r.cursor_offset) && r.cursor_offset >= 0
        && typeof r.step_offset === 'number' && Number.isSafeInteger(r.step_offset) && r.step_offset >= 0
        && typeof r.last_modified_sec === 'number' && Number.isFinite(r.last_modified_sec) && r.last_modified_sec >= 0
        && typeof r.step_count === 'number' && Number.isSafeInteger(r.step_count) && r.step_count >= 0
        && typeof r.committed_at === 'number' && Number.isFinite(r.committed_at) && r.committed_at >= 0
        && (r.unresolved_ts_offset === undefined || (typeof r.unresolved_ts_offset === 'number' && Number.isSafeInteger(r.unresolved_ts_offset) && r.unresolved_ts_offset >= 0));
}

export function validLocalSourceReceipt(item: unknown): item is LocalSourceReceipt {
    if (!item || typeof item !== 'object')
        return false;
    const r = item as LocalSourceReceipt;
    return typeof r.source_id === 'string' && r.source_id.length > 0
        && typeof r.mtime_ms === 'number' && Number.isFinite(r.mtime_ms) && r.mtime_ms >= 0
        && typeof r.size === 'number' && Number.isSafeInteger(r.size) && r.size >= 0
        && typeof r.wal_mtime_ms === 'number' && Number.isFinite(r.wal_mtime_ms) && r.wal_mtime_ms >= 0
        && typeof r.wal_size === 'number' && Number.isSafeInteger(r.wal_size) && r.wal_size >= 0
        && typeof r.projection_version === 'number' && Number.isSafeInteger(r.projection_version) && r.projection_version >= 0
        && typeof r.committed_at === 'number' && Number.isFinite(r.committed_at) && r.committed_at >= 0;
}

export const isSyntheticRecoveredDb = (dbFile?: string): boolean =>
    dbFile === 'recovered_session.db' || dbFile === 'recovered_enterprise_session.db';

export function compactUnitPrice<T>(price: T): T {
    if (!price || typeof price !== 'object') return price;
    const { intervals: _intervals, ...rest } = price as Record<string, unknown> & { intervals?: unknown };
    return rest as T;
}

export function regular(path: string): void {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !isOwnedByCurrentUser(stat))
        throw Error(bt('ledger.err.file_identity_mismatch'));
}

export const initializedDbIdentities = new Set<string>();

let cachedWorkerRemoteMeta: {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
} | null = null;

let cachedWorkerObservedIdeModels: {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
} | null = null;

export function syncWorkerObservedIdeModels(ledgerPath: string): void {
    const ideModelsPath = join(dirname(ledgerPath), 'live-ide-models.json');
    if (!existsSync(ideModelsPath)) {
        return;
    }
    try {
        regular(ideModelsPath);
        const stat = lstatSync(ideModelsPath);
        if (stat.size > 2 * 1024 * 1024) return;
        if (
            cachedWorkerObservedIdeModels &&
            cachedWorkerObservedIdeModels.path === ideModelsPath &&
            cachedWorkerObservedIdeModels.dev === stat.dev &&
            cachedWorkerObservedIdeModels.ino === stat.ino &&
            cachedWorkerObservedIdeModels.size === stat.size &&
            cachedWorkerObservedIdeModels.mtimeMs === stat.mtimeMs
        ) {
            return;
        }
        const parsed = JSON.parse(readFileSync(ideModelsPath, 'utf8')) as { schema?: unknown; observedAt?: unknown; models?: unknown } | null;
        if (!parsed || typeof parsed !== 'object' || (parsed.schema !== 1 && parsed.schema !== 2) || !Array.isArray(parsed.models)) {
            return;
        }
        const snapObservedAt = typeof parsed.observedAt === 'number' && Number.isFinite(parsed.observedAt) && parsed.observedAt > 0
            ? (parsed.observedAt > 1e11 ? Math.floor(parsed.observedAt / 1000) : Math.floor(parsed.observedAt))
            : Math.floor(stat.mtimeMs / 1000);
        const entries: ObservedIdeModelEntry[] = [];
        for (const raw of parsed.models.slice(0, 256)) {
            if (!raw || typeof raw !== 'object') continue;
            const m = raw as Record<string, unknown>;
            const modelId = typeof m.id === 'string'
                ? m.id.trim()
                : (typeof m.model_id === 'string' ? m.model_id.trim() : '');
            const modelOrAlias = typeof m.modelOrAlias === 'string' && m.modelOrAlias.trim()
                ? m.modelOrAlias.trim()
                : (typeof m.model_or_alias === 'string' && m.model_or_alias.trim() ? m.model_or_alias.trim() : null);
            if (!modelId && !modelOrAlias) continue;
            const displayName = typeof m.displayName === 'string' && m.displayName.trim()
                ? m.displayName.trim()
                : (typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : null);
            const rawMaxTokens = m.maxTokens ?? m.max_tokens;
            const rawMaxOut = m.maxOutputTokens ?? m.max_output_tokens;
            const rawProvider = m.modelProvider ?? m.model_provider;
            const rawIsInternal = m.isInternal ?? m.is_internal;
            const rawDeprecated = m.deprecated;
            const rawNonChat = m.nonChatSpecialized ?? m.non_chat_specialized;
            const rawInSelector = m.inModelSelector ?? m.in_model_selector;
            entries.push({
                modelId: modelId || modelOrAlias!,
                displayName,
                modelOrAlias,
                observedAt: snapObservedAt,
                sourceRank: OBSERVED_SOURCE_RANK.snapshot,
                ...(typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) ? { maxTokens: Math.trunc(rawMaxTokens) } : {}),
                ...(typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) ? { maxOutputTokens: Math.trunc(rawMaxOut) } : {}),
                ...(typeof rawProvider === 'string' && rawProvider.trim() ? { modelProvider: rawProvider.trim() } : {}),
                ...(typeof rawIsInternal === 'boolean' ? { isInternal: rawIsInternal } : {}),
                ...(typeof rawDeprecated === 'boolean' ? { deprecated: rawDeprecated } : {}),
                ...(typeof rawNonChat === 'boolean' ? { nonChatSpecialized: rawNonChat } : {}),
                ...(typeof rawInSelector === 'boolean' || rawInSelector === null ? { inModelSelector: rawInSelector } : {}),
            });
        }
        if (entries.length > 0) {
            registerObservedIdeModels(entries);
            bumpAggregateModelCatalogEpoch();
        }
        cachedWorkerObservedIdeModels = {
            path: ideModelsPath,
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    } catch {
        // live-ide-models.json 可读性异常时降级保留已有元数据
    }
}

export function syncWorkerRemoteMetadata(ledgerPath: string): void {
    const remotePath = join(dirname(ledgerPath), 'remote_pricing.json');
    if (!existsSync(remotePath)) {
        if (cachedWorkerRemoteMeta) {
            cachedWorkerRemoteMeta = null;
            resetAndRegisterRemoteModelMetadata({});
            bumpAggregateModelCatalogEpoch();
        }
        return;
    }
    try {
        regular(remotePath);
        const stat = lstatSync(remotePath);
        if (stat.size > 2 * 1024 * 1024) return;
        if (
            cachedWorkerRemoteMeta &&
            cachedWorkerRemoteMeta.path === remotePath &&
            cachedWorkerRemoteMeta.dev === stat.dev &&
            cachedWorkerRemoteMeta.ino === stat.ino &&
            cachedWorkerRemoteMeta.size === stat.size &&
            cachedWorkerRemoteMeta.mtimeMs === stat.mtimeMs
        ) {
            return;
        }
        const parsed = JSON.parse(readFileSync(remotePath, 'utf8')) as Record<string, unknown> | null;
        const remoteVer = typeof parsed?.feedVersion === 'string' ? parsed.feedVersion.trim() : '';
        const remoteUpdatedAt = typeof parsed?.feedUpdatedAt === 'string'
            ? parsed.feedUpdatedAt.trim()
            : (typeof parsed?.updatedAt === 'string' ? parsed.updatedAt.trim() : '');
        const verCmp = compareFeedFreshness(
            { version: remoteVer, updatedAt: remoteUpdatedAt },
            { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
        );
        const isOlderDatedFeed = verCmp === null || verCmp < 0;
        resetAndRegisterRemoteModelMetadata(parsed, {
            onlyNewEntries: isOlderDatedFeed,
            authoritativeSnapshot: !isOlderDatedFeed,
            ...(remoteUpdatedAt ? { updatedAt: remoteUpdatedAt } : {}),
        });
        bumpAggregateModelCatalogEpoch();
        cachedWorkerRemoteMeta = {
            path: remotePath,
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    } catch {
        // 远端缓存可读性异常时降级保留已有静态元数据
    }
}

export function getDbIdentity(dbPath: string): string {
    const dbStat = existsSync(dbPath) ? lstatSync(dbPath) : null;
    return dbStat ? `${dbPath}|${dbStat.dev}:${dbStat.ino}` : dbPath;
}

export function readLedgerMeta(db: DatabaseSync, key: string): string | null {
    try {
        const row = db.prepare('SELECT value FROM ledger_meta WHERE key=?').get(key) as { value?: unknown } | undefined;
        return typeof row?.value === 'string' ? row.value : null;
    } catch {
        return null;
    }
}

export function writeLedgerMeta(db: DatabaseSync, key: string, value: string): void {
    try {
        db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)').run(key, value);
    } catch {
        // ignore if read-only or table absent
    }
}

export function getDbRuntimeIdentity(db: DatabaseSync, dbPath: string): string {
    const instanceId = readLedgerMeta(db, 'ledger_instance_id') ?? '';
    return instanceId ? `${getDbIdentity(dbPath)}|${instanceId}` : getDbIdentity(dbPath);
}

export function refreshImportedRatesStamp(dbPath: string, db?: DatabaseSync): void {
    const ratesPath = join(dirname(dbPath), 'usage-rate-locks.json');
    if (!existsSync(ratesPath)) return;
    try {
        regular(ratesPath);
        const ratesStat = lstatSync(ratesPath);
        const stamp = `${ratesStat.dev}:${ratesStat.ino}:${ratesStat.size}:${ratesStat.mtimeMs}`;
        if (db) {
            writeLedgerMeta(db, 'imported_rates_stamp', stamp);
        }
    } catch {
        // ignore stamp refresh error
    }
}

export function syncRateLocksJsonMirrorIfBounded(db: DatabaseSync, dbPath: string, ratesPath: string): void {
    if (!syncRateLocksJsonMirrorBounded(db, ratesPath)) {
        return;
    }
    refreshImportedRatesStamp(dbPath, db);
}

const KNOWN_LEDGER_INIT_TABLES = new Set([
    'events',
    'event_revisions',
    'rate_locks',
    'rate_profiles',
    'event_aliases',
    'event_alias_sequences',
    'rate_changes',
    'snapshot_pins',
    'ledger_maintenance',
    'ledger_meta',
    'sync_receipts',
    'sync_receipts_by_env',
    'local_source_receipts',
    'quota_cycle_snapshots',
    'quota_cycle_snapshot_observations',
    'quota_cycle_snapshot_legacy_bounds',
    'event_index',
]);

export function hasCompletedLegacyImport(conn: DatabaseSync): boolean {
    const stamp = readLedgerMeta(conn, 'imported_legacy_stamp');
    return typeof stamp === 'string' && stamp.length > 0;
}

export function isRecoverablePartialInitDb(conn: DatabaseSync, uv: number): boolean {
    if (uv !== 0) return false;
    try {
        const tableRows = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name?: unknown }>;
        if (tableRows.length === 0) return false;
        const tableNames = tableRows.map(r => String(r.name ?? ''));
        if (!tableNames.every(name => KNOWN_LEDGER_INIT_TABLES.has(name))) {
            return false;
        }
        if (tableNames.includes('events')) {
            const cols = new Set(
                (conn.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
            );
            const hasV2Shape = ['event_key', 'timestamp', 'model', 'payload'].every(col => cols.has(col));
            const hasV3Shape = ['event_key', 'timestamp', 'model', 'input_tokens'].every(col => cols.has(col));
            if (!hasV2Shape && !hasV3Shape) {
                return false;
            }
        }
        for (const name of tableNames) {
            const countRow = conn.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n?: unknown } | undefined;
            if (Number(countRow?.n ?? 0) > 0) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

export function isEmptyUninitializedDb(conn: DatabaseSync, uv: number): boolean {
    return uv === 0 && Number(conn.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()?.n ?? 0) === 0;
}

export function isUninitializedOrPartialDb(conn: DatabaseSync, uv: number): boolean {
    return isEmptyUninitializedDb(conn, uv) || isRecoverablePartialInitDb(conn, uv);
}

export function withReadTransaction<T>(conn: DatabaseSync, fn: () => T): T {
    conn.exec('BEGIN DEFERRED');
    try {
        const out = fn();
        safeRollback(conn);
        return out;
    } catch (error) {
        safeRollback(conn);
        throw error;
    }
}

export function ensureAliasSequenceSchema(db: DatabaseSync): void {
    db.exec(EVENT_ALIAS_SEQUENCES_COMPACT_TABLE_SQL);
    const columns = db.prepare('PRAGMA table_info(event_aliases)').all();
    if (columns.some(column => column.name === 'created_seq')) {
        db.exec(`
            DROP TRIGGER IF EXISTS v3_events_superseded_on_event_insert;
            INSERT OR IGNORE INTO event_alias_sequences SELECT legacy_key, COALESCE(created_seq,0) FROM event_aliases;
            CREATE TABLE event_aliases_two_columns(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL) WITHOUT ROWID;
            INSERT INTO event_aliases_two_columns SELECT legacy_key,event_key FROM event_aliases;
            DROP TABLE event_aliases;
            ALTER TABLE event_aliases_two_columns RENAME TO event_aliases;
        `);
    }
    // Old writers can still replace or delete an alias. Clear its sidecar even with recursive_triggers disabled.
    db.exec(`
        CREATE INDEX IF NOT EXISTS aliases_event_key ON event_aliases(event_key);
        CREATE TRIGGER IF NOT EXISTS alias_sequence_on_insert BEFORE INSERT ON event_aliases
        BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=NEW.legacy_key; END;
        CREATE TRIGGER IF NOT EXISTS alias_sequence_on_delete AFTER DELETE ON event_aliases
        BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=OLD.legacy_key; END;
        DELETE FROM event_aliases WHERE legacy_key=event_key;
    `);
}

export function ensureQuotaObsMetaColumns(conn: DatabaseSync): void {
    const existingCols = new Set(
        (conn.prepare('PRAGMA table_info(quota_cycle_snapshot_observations)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    const colDefs: Array<[string, string]> = [
        ['subscription_tier', 'TEXT'],
        ['environment_kind', 'TEXT'],
        ['environment_id', 'TEXT'],
        ['pool_display_name', 'TEXT'],
        ['is_standalone', 'INTEGER'],
        ['included_subfamilies', 'TEXT'],
        ['excluded_subfamilies', 'TEXT'],
        ['cycle_start_sec', 'INTEGER'],
        ['cycle_reset_sec', 'INTEGER'],
        ['has_meta', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of colDefs) {
        if (!existingCols.has(col)) {
            conn.exec(`ALTER TABLE quota_cycle_snapshot_observations ADD COLUMN ${col} ${def}`);
        }
    }
}

// POSIX read-only SQLite connection pool: preserves SQLite's 64MB page cache across consecutive read queries
// (e.g., switching Insights ranges or opening Annual Report) while releasing promptly on writes or after 2.5s idle.
// Disabled on Windows to guarantee zero EBUSY contention when external processes/tests remove DB files.
let pooledReadConn: { path: string; identity: string; db: DatabaseSync; timer: NodeJS.Timeout | null } | null = null;

export function closePooledReadConn(): void {
    const entry = pooledReadConn;
    pooledReadConn = null;
    if (!entry) return;
    if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }
    try {
        entry.db.close();
    } catch {
        // ignore close errors
    }
}

export function getFileDevIno(filePath: string): string | null {
    try {
        const st = lstatSync(filePath);
        return `${st.dev}:${st.ino}`;
    } catch {
        return null;
    }
}

export function acquirePooledReadConn(path: string): { db: DatabaseSync; reused: boolean; identity: string | null } {
    const identity = getFileDevIno(path);
    if (pooledReadConn && identity && pooledReadConn.path === path && pooledReadConn.identity === identity) {
        if (pooledReadConn.timer) {
            clearTimeout(pooledReadConn.timer);
            pooledReadConn.timer = null;
        }
        return { db: pooledReadConn.db, reused: true, identity };
    }
    closePooledReadConn();
    return { db: new DatabaseSync(path, { readOnly: true }), reused: false, identity };
}

export function parkPooledReadConn(path: string, identity: string, db: DatabaseSync): void {
    // 挂起前解绑只读 mmap 并主动释放 SQLite 私有页缓存，避免空闲窗口继续占用映射页与数十 MB malloc 页。
    if (pooledReadConn) {
        if (pooledReadConn.db === db) {
            if (pooledReadConn.timer) {
                clearTimeout(pooledReadConn.timer);
                pooledReadConn.timer = null;
            }
        } else {
            closePooledReadConn();
        }
    }
    try { db.exec('PRAGMA mmap_size=0; PRAGMA shrink_memory;'); } catch {}
    pooledReadConn = { path, identity, db, timer: null };
    pooledReadConn.timer = setTimeout(() => {
        closePooledReadConn();
    }, 2500);
    pooledReadConn.timer.unref?.();
}

export function ensureLedgerSchemaInitialized(db: DatabaseSync, dbPath: string, version: number): void {
    const dbIdentity = getDbIdentity(dbPath);
    const currentInstanceId = (() => {
        try {
            const row = db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined;
            return typeof row?.value === 'string' && row.value.length > 0 ? row.value : '';
        } catch {
            return '';
        }
    })();
    const schemaCacheKey = currentInstanceId ? `${dbIdentity}|${currentInstanceId}` : '';
    if (version === LEDGER_SCHEMA_VERSION_V3 && schemaCacheKey && initializedDbIdentities.has(schemaCacheKey)) {
        db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
        return;
    }
    db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    let assignedInstance = '';
    // B03-01: 将全套建表、索引、触发器、实例标识与最终 PRAGMA user_version=3 放入同一事务，
    // 防止中断导致库停留在「有表但 user_version=0」或「user_version=3 但缺核心表」的半成品状态。
    db.exec('BEGIN IMMEDIATE;');
    try {
        // Recoverable empty partial v2 init (user_version=0, zero rows) gets cleanly replaced with v3 schema
        if (version === 0) {
            const existingEventsCols = new Set(
                (db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? '')),
            );
            if (existingEventsCols.has('payload')) {
                db.exec('DROP TABLE IF EXISTS event_index; DROP TABLE IF EXISTS events;');
            }
        }
        createV3BaseTables(db);
        ensureQuotaObsMetaColumns(db);
        ensureAliasSequenceSchema(db);
        createV3IndexesAndTriggers(db);
        const syncReceiptCols = new Set((db.prepare('PRAGMA table_info(sync_receipts)').all() as Array<{ name: string }>).map(column => column.name));
        if (!syncReceiptCols.has('incomplete')) db.exec('ALTER TABLE sync_receipts ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0');
        if (!syncReceiptCols.has('unresolved_ts_offset')) db.exec('ALTER TABLE sync_receipts ADD COLUMN unresolved_ts_offset INTEGER NOT NULL DEFAULT -1');
        if (version === 0) {
            db.prepare("INSERT OR IGNORE INTO ledger_meta(key,value) VALUES('storage_compaction_v', ?)").run(STORAGE_COMPACTION_VERSION);
        }
        db.prepare("INSERT OR IGNORE INTO ledger_meta(key,value) VALUES('ledger_instance_id', ?)").run(randomUUID());
        assignedInstance = String((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value ?? '');
        db.exec(`PRAGMA user_version=${LEDGER_SCHEMA_VERSION_V3};`);
        db.exec('COMMIT;');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
    if (assignedInstance) {
        initializedDbIdentities.add(`${dbIdentity}|${assignedInstance}`);
    }
}
