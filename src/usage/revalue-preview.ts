import { DatabaseSync } from 'node:sqlite';
import {
    chmodSync,
    copyFileSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    createLegacyRateLockVerifier,
    isUnpricedZeroSentinel,
    parseValidRateLockPriceJson,
    safeRollback,
} from '../usage-aggregate.js';
import {
    calculateEstimatedUsd,
    lookupPricingEntry,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
} from '../pricing.js';
import { resolveDatabaseModelFullName, type LedgerEvent } from '../usage-types.js';
import { bt } from '../i18n.js';
import {
    feesDigest,
    ledgerRevision,
    rateMirrorDigest,
    readRateMirror,
    removeReceiptTemps,
    revalueDigest,
    type RevalueLedgerOptions,
    type RevalueReceipt,
} from './revalue-mirror.js';
import { inspectConflictingLegacyRateLocks } from './revalue-audit.js';
import { hasRateProfilesTable } from './ledger-storage.js';
import {
    V3_EVENTS_SELECT_EVENT_COLS,
    hasV3EventsTable,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';

interface LegacyRateMirrorEntry {
    price?: unknown;
    p?: number;
    usd?: number;
}

interface LegacyRateMirrorFile {
    version?: number;
    profiles?: unknown[];
    entries?: Record<string, LegacyRateMirrorEntry>;
}

export function runRevaluePreview(
    db: DatabaseSync,
    path: string,
    reviews: string,
    options: RevalueLedgerOptions
): RevalueReceipt {
    if (options.mode === 'conflicting_legacy_only' && !Array.isArray(options.targetEventKeys)) {
        throw Error('Selective conflicting_legacy_only revaluation requires explicit approved targetEventKeys');
    }
    mkdirSync(reviews, { recursive: true, mode: 0o700 });
    removeReceiptTemps(reviews);
    try {
        let protectedJournalId: string | null = null;
        try {
            const jRow = db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get() as { value?: unknown } | undefined;
            if (typeof jRow?.value === 'string' && jRow.value) {
                const parsedJournal = JSON.parse(jRow.value) as { previewId?: unknown };
                if (typeof parsedJournal?.previewId === 'string' && parsedJournal.previewId.trim()) {
                    protectedJournalId = parsedJournal.previewId.trim().toLowerCase();
                }
            }
        } catch {
            protectedJournalId = null;
        }
        const entries = readdirSync(reviews);
        const knownReceiptIds = new Set<string>();
        if (protectedJournalId) {
            knownReceiptIds.add(protectedJournalId);
        }
        const previewReceipts = entries
            .filter(name => /^[0-9a-f-]{36}\.json$/i.test(name))
            .map(name => {
                const id = name.slice(0, -5);
                const idLower = id.toLowerCase();
                knownReceiptIds.add(idLower);
                if (protectedJournalId && idLower === protectedJournalId) return null;
                const receiptFile = join(reviews, name);
                try {
                    const parsed = JSON.parse(readFileSync(receiptFile, 'utf8')) as { phase?: unknown };
                    if (parsed?.phase && parsed.phase !== 'preview') return null;
                    const mtime = lstatSync(receiptFile).mtimeMs;
                    return { id, mtime };
                } catch {
                    return null;
                }
            })
            .filter((item): item is { id: string; mtime: number } => item !== null)
            .sort((a, b) => a.mtime - b.mtime);
        if (previewReceipts.length >= 5) {
            for (const stale of previewReceipts.slice(0, previewReceipts.length - 4)) {
                if (protectedJournalId && stale.id.toLowerCase() === protectedJournalId) continue;
                knownReceiptIds.delete(stale.id.toLowerCase());
                for (const suffix of [
                    '.json',
                    '-before.sqlite',
                    '-before.sqlite-wal',
                    '-before.sqlite-shm',
                    '-candidate.sqlite',
                    '-candidate.sqlite-wal',
                    '-candidate.sqlite-shm',
                    '-rates-before.json',
                ]) {
                    try { unlinkSync(join(reviews, stale.id + suffix)); } catch {}
                }
            }
        }
        for (const name of entries) {
            const match = name.match(/^([0-9a-f-]{36})(?:-(?:before|candidate)\.sqlite(?:-wal|-shm)?|-rates-before\.json)$/i);
            if (match && !knownReceiptIds.has(match[1]!.toLowerCase())) {
                try { unlinkSync(join(reviews, name)); } catch {}
            }
        }
    } catch {}

    const id = randomUUID();
    const backup = join(reviews, id + '-before.sqlite');
    const candidate = join(reviews, id + '-candidate.sqlite');
    const receiptFile = join(reviews, id + '.json');
    const ratesBeforeFile = join(reviews, id + '-rates-before.json');
    const cleanupPreviewArtifacts = () => {
        for (const targetFile of [receiptFile, backup, candidate, ratesBeforeFile]) {
            for (const suffix of ['', '-wal', '-shm']) {
                try { unlinkSync(targetFile + suffix); } catch {}
            }
        }
    };

    try {
        const sourceRevision = ledgerRevision(db);
        const sourceFeesDigest = feesDigest(db);
        const ratesPath = join(dirname(path), 'usage-rate-locks.json');
        const rateBytes = readRateMirror(ratesPath);
        const rateDigest = rateMirrorDigest(rateBytes);
        if (rateBytes) {
            writeFileSync(ratesBeforeFile, rateBytes, { mode: 0o600 });
        }

        // Build lightweight before/candidate rate_locks databases via pure SQLite ATTACH + file copy (O(1) JS memory).
        const baselineInit = new DatabaseSync(backup);
        try {
            baselineInit.exec('CREATE TABLE IF NOT EXISTS rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);');
        } finally {
            baselineInit.close();
        }
        if (process.platform !== 'win32') chmodSync(backup, 0o600);

        db.exec(`ATTACH DATABASE '${backup.replace(/'/g, "''")}' AS rev_before`);
        try {
            const hasMainProfiles = hasRateProfilesTable(db);
            const copySql = hasMainProfiles
                ? 'BEGIN IMMEDIATE; INSERT OR IGNORE INTO rev_before.rate_locks SELECT l.event_key, COALESCE(rp.unit_price, l.unit_price), l.usd FROM main.rate_locks l LEFT JOIN main.rate_profiles rp ON rp.ref = l.unit_price; COMMIT;'
                : 'BEGIN IMMEDIATE; INSERT OR IGNORE INTO rev_before.rate_locks SELECT event_key,unit_price,usd FROM main.rate_locks; COMMIT;';
            db.exec(copySql);
        } catch (err) {
            safeRollback(db);
            throw err;
        } finally {
            try { db.exec('DETACH DATABASE rev_before'); } catch {}
        }

        if (rateBytes) {
            const rates = JSON.parse(rateBytes.toString()) as LegacyRateMirrorFile;
            if (rates.version !== 1 || !rates.entries || typeof rates.entries !== 'object') {
                throw Error(bt('revalue.err.rate_ledger_unverified'));
            }
            const baselineRates = new DatabaseSync(backup);
            try {
                const insert = baselineRates.prepare('INSERT OR IGNORE INTO rate_locks VALUES(?,?,?)');
                baselineRates.exec('BEGIN IMMEDIATE');
                try {
                    let batchCount = 0;
                    for (const [key, value] of Object.entries<LegacyRateMirrorEntry>(rates.entries)) {
                        const price = value?.price ?? (typeof value?.p === 'number' ? rates.profiles?.[value.p] : undefined);
                        if (!price || typeof value?.usd !== 'number' || !Number.isFinite(value.usd) || value.usd < 0) {
                            throw Error(bt('revalue.err.rate_entry_invalid'));
                        }
                        insert.run(key, JSON.stringify(price), value.usd);
                        batchCount++;
                        if (batchCount % 5000 === 0) {
                            baselineRates.exec('COMMIT; BEGIN IMMEDIATE;');
                        }
                    }
                    baselineRates.exec('COMMIT');
                } catch (err) {
                    safeRollback(baselineRates);
                    throw err;
                }
            } finally {
                baselineRates.close();
            }
        }

        copyFileSync(backup, candidate);
        if (process.platform !== 'win32') chmodSync(candidate, 0o600);

        const liveFileSet = options.liveFiles ? new Set(options.liveFiles) : null;
        const unitPriceParseCache = new Map<string, ApiPricing | null>();
        const parseUnitPrice = (raw: string): ApiPricing | null => {
            if (unitPriceParseCache.has(raw)) return unitPriceParseCache.get(raw) ?? null;
            const hit = parseValidRateLockPriceJson(raw);
            if (unitPriceParseCache.size < 4096) unitPriceParseCache.set(raw, hit);
            return hit;
        };
        const compactPriceCache = new Map<ApiPricing, string>();
        const getCompactJson = (price: ApiPricing): string => {
            let hit = compactPriceCache.get(price);
            if (!hit) {
                const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
                hit = JSON.stringify(compactPrice);
                if (compactPriceCache.size < 4096) compactPriceCache.set(price, hit);
            }
            return hit;
        };

        let before = 0;
        let after = 0;
        let unknown = 0;
        let backupDb: DatabaseSync | null = null;
        let candidateDb: DatabaseSync | null = null;
        let suspiciousConflictingKeys: Set<string> | null = null;
        try {
            const openedBackupDb = new DatabaseSync(backup, { readOnly: true });
            backupDb = openedBackupDb;
            const openedCandidateDb = new DatabaseSync(candidate);
            candidateDb = openedCandidateDb;
            const selectBackupLock = openedBackupDb.prepare('SELECT unit_price,usd FROM rate_locks WHERE event_key=?');
            const upsertCandidateLock = openedCandidateDb.prepare(
                'INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd'
            );
            const deleteCandidateLock = openedCandidateDb.prepare('DELETE FROM rate_locks WHERE event_key=?');

            openedCandidateDb.exec('PRAGMA synchronous=OFF; BEGIN IMMEDIATE;');
            let pendingCandidateOps = 0;
            const flushCandidateBatchIfNeeded = () => {
                pendingCandidateOps++;
                if (pendingCandidateOps >= 5000) {
                    openedCandidateDb.exec('COMMIT; BEGIN IMMEDIATE;');
                    pendingCandidateOps = 0;
                }
            };

            const legacyLockVerifier = createLegacyRateLockVerifier(db);
            suspiciousConflictingKeys = options.mode === 'conflicting_legacy_only'
                ? (() => {
                    const allowed = new Set(
                        (options.targetEventKeys ?? [])
                            .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                            .map(k => k.trim())
                    );
                    if (allowed.size === 0) return new Set<string>();
                    const detected = new Set(
                        inspectConflictingLegacyRateLocks(db, {
                            prices: options.prices,
                            liveFiles: options.liveFiles,
                            rateLocksDb: openedBackupDb,
                        }).suspiciousEvents.map(item => item.event_key)
                    );
                    for (const key of [...detected]) {
                        if (!allowed.has(key)) detected.delete(key);
                    }
                    return detected;
                })()
                : null;
            const isV3Events = hasV3EventsTable(db);
            const iterRows = isV3Events
                ? db.prepare(`SELECT ${V3_EVENTS_SELECT_EVENT_COLS('e')} FROM events e WHERE e.is_superseded=0`).iterate()
                : db.prepare('SELECT e.event_key,e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL').iterate();
            for (const row of iterRows as Iterable<Record<string, unknown>>) {
                const event = isV3Events
                    ? v3RowToLedgerEvent(row)
                    : (JSON.parse(String(row.payload)) as LedgerEvent);
                if (event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db' || (!event.source_id && event.db_file && liveFileSet?.has(event.db_file))) {
                    continue;
                }
                const eventKey = String(row.event_key);
                const rawLockRow = selectBackupLock.get(eventKey) as { unit_price?: string; usd?: number } | undefined;
                const canInheritLegacy = Boolean(
                    typeof event.legacy_event_key === 'string' &&
                    event.legacy_event_key &&
                    legacyLockVerifier.canInheritLegacyLock(eventKey, event.legacy_event_key, event)
                );
                const legacyLockRow = !rawLockRow && canInheritLegacy && event.legacy_event_key
                    ? (selectBackupLock.get(event.legacy_event_key) as { unit_price?: string; usd?: number } | undefined)
                    : undefined;
                const lockRow = rawLockRow ?? legacyLockRow;
                const locked = lockRow?.unit_price ? parseUnitPrice(String(lockRow.unit_price)) : null;
                const lockUsd = lockRow?.usd !== undefined && lockRow?.usd !== null ? Number(lockRow.usd) : null;
                const cw = event.cache_write_tokens ?? 0;
                const lockedMissingCw = Boolean(
                    locked &&
                    cw > 0 &&
                    (() => {
                        const eff = resolveContextTierPricing(locked, event.input_tokens + event.cached_tokens + cw);
                        return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
                    })()
                );
                const zeroSentinel = isUnpricedZeroSentinel(locked);
                const canReuseBackupLock = Boolean(locked && !zeroSentinel && !lockedMissingCw);
                if (canReuseBackupLock && lockUsd !== null && event.timestamp_seconds > 0) {
                    before += lockUsd;
                }

                const normalizedModel = resolveDatabaseModelFullName(event.model, null);
                const price = resolvePricingForTimestamp(
                    lookupPricingEntry(options.prices, normalizedModel)?.entry,
                    event.timestamp_seconds,
                    normalizedModel
                );
                const effectiveNewPrice = price ? resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw) : null;
                const newPriceMissingCw = cw > 0 && (!effectiveNewPrice || !Number.isFinite(effectiveNewPrice.cacheWrite) || effectiveNewPrice.cacheWrite! < 0);
                const newPriceValid = Boolean(price && !isUnpricedZeroSentinel(price) && effectiveNewPrice && !newPriceMissingCw);
                if (!newPriceValid) {
                    unknown++;
                }
                const unpriced = !canReuseBackupLock;
                const willReprice = newPriceValid && (
                    options.mode === 'conflicting_legacy_only'
                        ? Boolean(suspiciousConflictingKeys?.has(eventKey))
                        : (options.mode !== 'unpriced_only' || unpriced)
                );

                if (options.mode === 'conflicting_legacy_only') {
                    if (willReprice && price) {
                        deleteCandidateLock.run(eventKey);
                        if (canInheritLegacy && typeof event.legacy_event_key === 'string' && event.legacy_event_key) {
                            deleteCandidateLock.run(event.legacy_event_key);
                        }
                        if (event.timestamp_seconds > 0) {
                            const nextUsd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
                            after += nextUsd;
                            upsertCandidateLock.run(eventKey, getCompactJson(price), nextUsd);
                        }
                        flushCandidateBatchIfNeeded();
                    } else if (canReuseBackupLock && lockUsd !== null && event.timestamp_seconds > 0) {
                        // Strictly leave all non-target events untouched in selective mode:
                        // never backfill unpriced locks or rewrite existing lock amounts outside the approved set.
                        after += lockUsd;
                    }
                } else if (willReprice && price) {
                    deleteCandidateLock.run(eventKey);
                    if (canInheritLegacy && typeof event.legacy_event_key === 'string' && event.legacy_event_key) {
                        deleteCandidateLock.run(event.legacy_event_key);
                    }
                    if (event.timestamp_seconds > 0) {
                        const nextUsd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
                        after += nextUsd;
                        upsertCandidateLock.run(eventKey, getCompactJson(price), nextUsd);
                    }
                    flushCandidateBatchIfNeeded();
                } else if (event.timestamp_seconds > 0) {
                    if (canReuseBackupLock && locked) {
                        const nextUsd = !event.source_id && lockUsd !== null
                            ? lockUsd
                            : calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, locked, cw);
                        after += nextUsd;
                        if (lockUsd === null || lockUsd !== nextUsd) {
                            const targetLockKey = rawLockRow
                                ? eventKey
                                : (canInheritLegacy && typeof event.legacy_event_key === 'string' && event.legacy_event_key ? event.legacy_event_key : eventKey);
                            upsertCandidateLock.run(targetLockKey, getCompactJson(locked), nextUsd);
                            flushCandidateBatchIfNeeded();
                        }
                    } else if (newPriceValid && price) {
                        const nextUsd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
                        after += nextUsd;
                        upsertCandidateLock.run(eventKey, getCompactJson(price), nextUsd);
                        flushCandidateBatchIfNeeded();
                    }
                }
            }
            candidateDb.exec('COMMIT; PRAGMA synchronous=FULL;');
        } catch (err) {
            if (candidateDb) safeRollback(candidateDb);
            throw err;
        } finally {
            try { backupDb?.close(); } catch {}
            try { candidateDb?.close(); } catch {}
        }

        // Compute exact changedCount & top-100 diff samples cleanly inside SQLite (O(1) JS memory).
        const diffDb = new DatabaseSync(candidate, { readOnly: true });
        const changes: { key: string; before: number | null; after: number | null }[] = [];
        let changedCount = 0;
        try {
            diffDb.exec(`ATTACH DATABASE '${backup.replace(/'/g, "''")}' AS bk`);
            if (options.mode === 'conflicting_legacy_only') {
                const approvedSet = suspiciousConflictingKeys ?? new Set<string>();
                const allDiffRows = diffDb.prepare(`
                    SELECT c.event_key AS key
                    FROM main.rate_locks c
                    LEFT JOIN bk.rate_locks b ON b.event_key=c.event_key
                    WHERE b.event_key IS NULL OR b.usd <> c.usd OR b.unit_price <> c.unit_price
                    UNION
                    SELECT b.event_key AS key
                    FROM bk.rate_locks b
                    LEFT JOIN main.rate_locks c ON c.event_key=b.event_key
                    WHERE c.event_key IS NULL
                `).all() as Array<{ key?: unknown }>;
                for (const r of allDiffRows) {
                    const k = String(r.key ?? '');
                    if (!approvedSet.has(k)) {
                        throw Error(`Selective revaluation candidate mutated unapproved key: ${k}`);
                    }
                }
            }
            changedCount = Number(
                diffDb.prepare(`
                    SELECT (
                        SELECT COUNT(*) FROM main.rate_locks c LEFT JOIN bk.rate_locks b ON b.event_key=c.event_key
                        WHERE b.event_key IS NULL OR b.usd <> c.usd OR b.unit_price <> c.unit_price
                    ) + (
                        SELECT COUNT(*) FROM bk.rate_locks b LEFT JOIN main.rate_locks c ON c.event_key=b.event_key
                        WHERE c.event_key IS NULL
                    ) AS n
                `).get()?.n ?? 0
            );
            const sampleRows = diffDb.prepare(`
                SELECT key, before_usd, after_usd FROM (
                    SELECT c.event_key AS key, b.usd AS before_usd, c.usd AS after_usd
                    FROM main.rate_locks c
                    LEFT JOIN bk.rate_locks b ON b.event_key=c.event_key
                    WHERE b.event_key IS NULL OR b.usd <> c.usd OR b.unit_price <> c.unit_price
                    UNION ALL
                    SELECT b.event_key AS key, b.usd AS before_usd, NULL AS after_usd
                    FROM bk.rate_locks b
                    LEFT JOIN main.rate_locks c ON c.event_key=b.event_key
                    WHERE c.event_key IS NULL
                )
                LIMIT 100
            `).all() as Array<{ key: unknown; before_usd: unknown; after_usd: unknown }>;
            for (const s of sampleRows) {
                changes.push({
                    key: String(s.key),
                    before: s.before_usd !== null && s.before_usd !== undefined ? Number(s.before_usd) : null,
                    after: s.after_usd !== null && s.after_usd !== undefined ? Number(s.after_usd) : null,
                });
            }
        } finally {
            try { diffDb.exec('DETACH DATABASE bk'); } catch {}
            diffDb.close();
        }

        let candidateFeesDigest: string;
        const candCheckDb = new DatabaseSync(candidate);
        try {
            candidateFeesDigest = feesDigest(candCheckDb);
        } finally {
            candCheckDb.close();
        }

        if (ledgerRevision(db) !== sourceRevision || feesDigest(db) !== sourceFeesDigest) {
            throw Error(bt('revalue.err.usage_changed'));
        }
        const roundedBefore = Math.round(before * 1e8) / 1e8;
        const roundedAfter = Math.round(after * 1e8) / 1e8;
        const approvedTargetKeys = options.mode === 'conflicting_legacy_only'
            ? [...(suspiciousConflictingKeys ?? [])].sort()
            : undefined;
        const receipt: RevalueReceipt = {
            schema: 1,
            previewId: id,
            sourceRevision,
            sourceFeesDigest,
            candidateFeesDigest,
            rateDigest,
            priceDigest: revalueDigest(options.prices),
            backup,
            candidate,
            mode: options.mode ?? 'force_all',
            ...(approvedTargetKeys !== undefined ? { approvedTargetKeys } : {}),
            before: roundedBefore,
            after: roundedAfter,
            changedCount,
            unverifiableCount: unknown,
            samples: changes,
            requiresConfirmation: true,
        };
        writeFileSync(receiptFile, JSON.stringify(receipt, null, 2), { mode: 0o600, flag: 'wx' });
        return receipt;
    } catch (err) {
        cleanupPreviewArtifacts();
        throw err;
    }
}
