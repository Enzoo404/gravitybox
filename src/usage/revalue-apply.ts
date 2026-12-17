import { DatabaseSync } from 'node:sqlite';
import { readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import { safeRollback } from '../usage-aggregate.js';
import { bt } from '../i18n.js';
import {
    MAX_RATE_LOCKS_JSON_MIRROR_ROWS,
    currentRateMirrorDigest,
    feesDigest,
    ledgerRevision,
    rateMirrorDigest,
    readRateMirror,
    removeReceiptTemps,
    replaceFile,
    revalueDigest,
    serializeRateLocks,
    verifyDbLocksMatchSnapshot,
    writeRateLocksJsonMirror,
    type RevalueJournal,
    type RevalueLedgerOptions,
    type RevalueReceipt,
} from './revalue-mirror.js';
import { runRevaluePreview } from './revalue-preview.js';
import {
    createRateProfileEncoder,
    hasRateProfilesTable,
} from './ledger-storage.js';

export function settlePendingRevalueJournal(
    db: DatabaseSync,
    dbPath: string,
): { settled: boolean; previewId?: string } {
    let savedJournal: RevalueJournal | null = null;
    try {
        const row = db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get() as { value?: unknown } | undefined;
        savedJournal = typeof row?.value === 'string' ? JSON.parse(row.value) as RevalueJournal : null;
    } catch {
        return { settled: false };
    }
    if (!savedJournal || typeof savedJournal.previewId !== 'string' || !/^[a-f0-9-]{36}$/i.test(savedJournal.previewId)) {
        return { settled: false };
    }
    if (savedJournal.settled === true) {
        return { settled: false };
    }
    const reviews = join(dirname(dbPath), 'ledger-reviews');
    const previewId = String(savedJournal.previewId);
    const receiptPath = join(reviews, previewId + '.json');
    const ratesPath = join(dirname(dbPath), 'usage-rate-locks.json');
    let receipt: RevalueReceipt | null;
    try {
        receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as RevalueReceipt | null;
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && savedJournal.phase === 'restored') {
            const settledJournal: RevalueJournal = { ...savedJournal, settled: true };
            db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(JSON.stringify(settledJournal));
            return { settled: true, previewId };
        }
        throw err;
    }
    if (!receipt || receipt.schema !== 1) {
        throw Error(bt('revalue.err.pending_journal'));
    }
    const expectedTargetPath = join(reviews, previewId + (savedJournal.phase === 'applied' ? '-candidate.sqlite' : '-before.sqlite'));
    const expectedCompanionPath = join(reviews, previewId + (savedJournal.phase === 'applied' ? '-before.sqlite' : '-candidate.sqlite'));
    const targetSnapPath = savedJournal.phase === 'applied' ? receipt.candidate : receipt.backup;
    const companionPath = savedJournal.phase === 'applied' ? receipt.backup : receipt.candidate;
    if (targetSnapPath !== expectedTargetPath || (companionPath !== undefined && companionPath !== expectedCompanionPath)) {
        throw Error(bt('revalue.err.restore_path_invalid'));
    }

    const currentFeesDigest = feesDigest(db);
    const exactFeesMatch = typeof savedJournal.appliedFeesDigest === 'string' && currentFeesDigest === savedJournal.appliedFeesDigest;
    if (!exactFeesMatch) {
        const currentRev = ledgerRevision(db);
        const canVerifyPostCommit =
            typeof savedJournal.sourceRevision === 'number' &&
            currentRev > savedJournal.sourceRevision &&
            verifyDbLocksMatchSnapshot(db, expectedTargetPath, expectedCompanionPath);
        if (!canVerifyPostCommit) {
            throw Error(bt('revalue.err.pending_journal'));
        }
    }

    const lockCount = Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n ?? 0);
    if (receipt.rateDigest !== null && lockCount <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS) {
        writeRateLocksJsonMirror(db, ratesPath);
    }
    replaceFile(receiptPath, JSON.stringify({ ...receipt, ...savedJournal, settled: true }, null, 2));
    removeReceiptTemps(reviews, previewId);
    const settledJournal: RevalueJournal = { ...savedJournal, settled: true };
    db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(JSON.stringify(settledJournal));
    return { settled: true, previewId };
}

export function revalueLedger(db: DatabaseSync, path: string, options: RevalueLedgerOptions) {
    const reviews = join(dirname(path), 'ledger-reviews');
    if (options.action === 'preview') {
        return runRevaluePreview(db, path, reviews, options);
    }
    if (!options.confirmed || !options.previewId || !/^[a-f0-9-]{36}$/.test(options.previewId)) {
        throw Error(bt('revalue.err.confirm_required'));
    }
    const previewId = options.previewId;
    const receiptPath = join(reviews, previewId + '.json');
    let receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as RevalueReceipt;
    const ratesPath = join(dirname(path), 'usage-rate-locks.json');
    let journal: RevalueJournal | undefined;
    let savedJournal: RevalueJournal | null = null;
    try {
        const row = db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get();
        const saved = typeof row?.value === 'string' ? JSON.parse(row.value) as Partial<RevalueJournal> | null : null;
        if (saved && typeof saved.previewId === 'string' && /^[a-f0-9-]{36}$/i.test(saved.previewId)) {
            savedJournal = saved as RevalueJournal;
            if (savedJournal.previewId === previewId) journal = savedJournal;
        }
    } catch (error) {
        warnThrottled('usage-revalue', 'read pending revalue journal failed', error);
    }

    const applying = options.action === 'apply';
    if (applying && options.mode !== undefined && receipt.mode && options.mode !== receipt.mode) {
        throw Error(`Revalue mode mismatch: requested ${String(options.mode)}, preview was ${String(receipt.mode)}`);
    }
    const expectedCandidatePath = join(reviews, previewId + '-candidate.sqlite');
    const expectedBackupPath = join(reviews, previewId + '-before.sqlite');
    if (applying && receipt.mode === 'conflicting_legacy_only') {
        if (!Array.isArray(receipt.approvedTargetKeys)) {
            throw Error('Selective revaluation receipt is missing approvedTargetKeys');
        }
        const approvedSet = new Set<string>(
            receipt.approvedTargetKeys
                .filter((k: unknown): k is string => typeof k === 'string' && k.trim().length > 0)
                .map((k: string) => k.trim())
        );
        if (options.targetEventKeys !== undefined) {
            const requestedSet = new Set(
                options.targetEventKeys
                    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                    .map(k => k.trim())
            );
            for (const key of approvedSet) {
                if (!requestedSet.has(key)) {
                    throw Error(`Selective revaluation apply targetEventKeys missing approved key: ${key}`);
                }
            }
        }
        if (receipt.candidate !== expectedCandidatePath || receipt.backup !== expectedBackupPath) {
            throw Error('Selective revaluation receipt paths do not match expected stateDir snapshot paths');
        }
        const verifyDiffDb = new DatabaseSync(expectedCandidatePath, { readOnly: true });
        try {
            verifyDiffDb.exec(`ATTACH DATABASE '${expectedBackupPath.replace(/'/g, "''")}' AS bk`);
            const diffRows = verifyDiffDb.prepare(`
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
            for (const r of diffRows) {
                const k = String(r.key ?? '');
                if (!approvedSet.has(k)) {
                    throw Error(`Selective revaluation apply blocked unapproved key mutation: ${k}`);
                }
            }
        } finally {
            try { verifyDiffDb.exec('DETACH DATABASE bk'); } catch {}
            verifyDiffDb.close();
        }
    }
    const phase = applying ? 'applied' : 'restored';
    const currentRev = ledgerRevision(db);
    const currentFeesDigest = feesDigest(db);
    const diskDigest = currentRateMirrorDigest(ratesPath);

    // P1-5: Never overwrite an unfinished revalue_journal belonging to a different previewId.
    // A previous revaluation is finished once its receipt file records the matching phase & fees digest
    // (the receipt is written strictly after SQLite COMMIT and external mirror sync).
    if (savedJournal && savedJournal.previewId !== previewId && savedJournal.settled !== true) {
        const prevReceiptPath = join(reviews, savedJournal.previewId + '.json');
        let prevUnfinished = false;
        try {
            const prevReceipt = JSON.parse(readFileSync(prevReceiptPath, 'utf8')) as Partial<RevalueReceipt> | null;
            if (prevReceipt?.phase !== savedJournal.phase) {
                prevUnfinished = true;
            } else if (
                savedJournal.phase === 'applied' &&
                typeof savedJournal.appliedFeesDigest === 'string' &&
                prevReceipt?.appliedFeesDigest &&
                prevReceipt.appliedFeesDigest !== savedJournal.appliedFeesDigest
            ) {
                prevUnfinished = true;
            }
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (savedJournal.phase === 'applied' || code !== 'ENOENT') {
                prevUnfinished = true;
            }
        }
        if (prevUnfinished) {
            throw Error(bt('revalue.err.pending_journal'));
        }
    }

    if (receipt.schema !== 1 || (applying && receipt.priceDigest !== revalueDigest(options.prices))) {
        throw Error(bt('revalue.err.changed_after_preview'));
    }

    if (
        savedJournal &&
        savedJournal.previewId === previewId &&
        savedJournal.settled !== true &&
        typeof savedJournal.sourceRevision === 'number' &&
        ledgerRevision(db) > savedJournal.sourceRevision
    ) {
        try {
            const settled = settlePendingRevalueJournal(db, path);
            if (settled.settled) {
                receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as RevalueReceipt;
                const refreshedRow = db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get();
                const refreshed = typeof refreshedRow?.value === 'string' ? JSON.parse(refreshedRow.value) as Partial<RevalueJournal> | null : null;
                if (refreshed && refreshed.previewId === previewId) {
                    savedJournal = refreshed as RevalueJournal;
                    journal = savedJournal;
                }
            }
        } catch (error) {
            warnThrottled('usage-revalue', 'settle pending revalue journal failed', error);
        }
    }
    const postPreviewEventAdded = typeof receipt.sourceRevision === 'number' && currentRev > receipt.sourceRevision;
    if (receipt.sourceRevision !== currentRev && !postPreviewEventAdded) {
        throw Error(bt('revalue.err.changed_after_preview'));
    }

    // B03-02: 若本 preview 已在 SQLite 提交并结算，即使后续正常入账推进了 event_revisions，同 previewId 重试 apply 仍保持幂等成功；
    // 若尚未应用即有新入账，则必须按原规则拒绝过时预览。
    if (applying && postPreviewEventAdded) {
        const alreadyApplied =
            receipt.phase === 'applied' &&
            receipt.candidate === expectedCandidatePath &&
            receipt.backup === expectedBackupPath &&
            verifyDbLocksMatchSnapshot(db, expectedCandidatePath, expectedBackupPath);
        if (!alreadyApplied) {
            throw Error(bt('revalue.err.changed_after_preview'));
        }
        return {
            before: receipt.before,
            after: receipt.after,
            previewId,
            backupPath: receipt.backup,
            message: bt('revalue.msg.applied'),
        };
    }

    // B03-02: 已应用重估后若又有新事件入账，撤销时仅恢复预览期范围内的事件费率锁，完整保留预览之后新入账事件的费率锁。
    if (!applying && postPreviewEventAdded) {
        if (
            receipt.phase !== 'applied' ||
            receipt.candidate !== expectedCandidatePath ||
            receipt.backup !== expectedBackupPath
        ) {
            throw Error(bt('revalue.err.rates_changed_after_confirm'));
        }
        if (!verifyDbLocksMatchSnapshot(db, expectedCandidatePath, expectedBackupPath)) {
            throw Error(bt('revalue.err.rates_changed_after_confirm'));
        }
        const lockCountNow = Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n ?? 0);
        if (diskDigest !== null && lockCountNow <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS) {
            const sqliteDigestNow = rateMirrorDigest(serializeRateLocks(db));
            if (
                diskDigest !== sqliteDigestNow &&
                diskDigest !== receipt.appliedRateDigest &&
                diskDigest !== receipt.rateDigest
            ) {
                throw Error(bt('revalue.err.rates_changed_after_confirm'));
            }
        }
        db.exec(`ATTACH DATABASE '${expectedBackupPath.replace(/'/g, "''")}' AS bk`);
        db.exec(`ATTACH DATABASE '${expectedCandidatePath.replace(/'/g, "''")}' AS cand`);
        let nextJournalPartial: RevalueJournal;
        try {
            db.exec('BEGIN IMMEDIATE;');
            db.exec(
                'DELETE FROM rate_locks WHERE event_key IN (SELECT c.event_key FROM cand.rate_locks c LEFT JOIN bk.rate_locks b ON b.event_key=c.event_key WHERE b.event_key IS NULL);'
            );
            if (hasRateProfilesTable(db)) {
                const encoder = createRateProfileEncoder(db);
                const upsertLock = db.prepare('INSERT OR REPLACE INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)');
                for (const row of db.prepare('SELECT event_key,unit_price,usd FROM bk.rate_locks').iterate() as Iterable<{ event_key?: unknown; unit_price?: unknown; usd?: unknown }>) {
                    upsertLock.run(String(row.event_key), encoder.encode(String(row.unit_price)), Number(row.usd));
                }
            } else {
                db.exec('INSERT OR REPLACE INTO rate_locks SELECT * FROM bk.rate_locks;');
            }
            db.exec(
                "INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),0); DELETE FROM ledger_meta WHERE key='rates_reconciled_rev';"
            );
            nextJournalPartial = {
                previewId,
                phase: 'restored',
                sourceRevision: currentRev,
                sourceFeesDigest: receipt.sourceFeesDigest,
                appliedFeesDigest: feesDigest(db),
                appliedRateDigest: receipt.rateDigest,
                completedAt: new Date().toISOString(),
            };
            db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(JSON.stringify(nextJournalPartial));
            db.exec('COMMIT;');
        } catch (error) {
            safeRollback(db);
            throw error;
        } finally {
            try { db.exec('DETACH DATABASE cand'); } catch {}
            try { db.exec('DETACH DATABASE bk'); } catch {}
        }
        if ((receipt.rateDigest !== null || diskDigest !== null) && lockCountNow <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS) {
            writeRateLocksJsonMirror(db, ratesPath);
        }
        replaceFile(receiptPath, JSON.stringify({ ...receipt, ...nextJournalPartial, settled: true }, null, 2));
        removeReceiptTemps(reviews, previewId);
        db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(
            JSON.stringify({ ...nextJournalPartial, settled: true })
        );
        return {
            before: receipt.before,
            after: receipt.before,
            previewId,
            backupPath: receipt.backup,
            message: bt('revalue.msg.restored'),
        };
    }

    const sourceRateDigest: string | null = receipt.rateDigest;
    const effectivePhase = journal?.phase ?? receipt.phase;
    const effectiveFeesDigest = journal?.appliedFeesDigest ?? receipt.appliedFeesDigest;
    const recordedAppliedRateDigest: string | null | undefined = journal?.appliedRateDigest !== undefined
        ? journal.appliedRateDigest : receipt.appliedRateDigest;
    const lockCount = () => Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n ?? 0);
    // Old completed receipts predate appliedRateDigest. Only infer it from the
    // verified SQLite rate set, never from the current external mirror.
    const appliedRateDigest = recordedAppliedRateDigest === undefined && effectivePhase === 'applied'
        && effectiveFeesDigest === currentFeesDigest && sourceRateDigest !== null
        && lockCount() <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS
        ? rateMirrorDigest(serializeRateLocks(db)) : recordedAppliedRateDigest;
    const rejectRateDrift = () => Error(applying ? bt('revalue.err.history_changed_after_preview') : bt('revalue.err.rates_changed_after_confirm'));
    const replay = journal?.phase === phase && journal.appliedFeesDigest === currentFeesDigest;
    const pendingApply = journal?.phase === 'applied' && receipt.phase !== 'applied';
    if (replay) {
        if (diskDigest !== sourceRateDigest && diskDigest !== appliedRateDigest) throw rejectRateDrift();
    } else if (applying) {
        if (diskDigest !== sourceRateDigest || receipt.sourceFeesDigest !== currentFeesDigest) throw rejectRateDrift();
    } else if (
        effectivePhase !== 'applied' || effectiveFeesDigest !== currentFeesDigest ||
        (diskDigest !== appliedRateDigest && !((pendingApply || appliedRateDigest === undefined) && diskDigest === sourceRateDigest))
    ) {
        throw rejectRateDrift();
    }

    let mirrorBytes: Buffer | null | undefined;
    if (!applying && diskDigest !== sourceRateDigest) {
        mirrorBytes = readRateMirror(join(reviews, previewId + '-rates-before.json'));
        if (rateMirrorDigest(mirrorBytes) !== sourceRateDigest) throw rejectRateDrift();
    }
    const prepareAppliedMirror = () => {
        if (sourceRateDigest !== null && lockCount() <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS) {
            mirrorBytes = serializeRateLocks(db);
            return rateMirrorDigest(mirrorBytes);
        }
        return sourceRateDigest;
    };

    let nextJournal: RevalueJournal;
    if (replay) {
        nextJournal = {
            ...journal!,
            appliedRateDigest: applying && diskDigest === sourceRateDigest
                ? prepareAppliedMirror()
                : appliedRateDigest ?? sourceRateDigest,
        };
        if (applying && appliedRateDigest !== undefined && nextJournal.appliedRateDigest !== appliedRateDigest) {
            throw rejectRateDrift();
        }
    } else {
        const selected = applying ? receipt.candidate : receipt.backup;
        if (selected !== join(reviews, previewId + (applying ? '-candidate.sqlite' : '-before.sqlite'))) {
            throw Error(bt('revalue.err.restore_path_invalid'));
        }
        db.exec(`ATTACH DATABASE '${selected.replace(/'/g, "''")}' AS reviewed`);
        try {
            const expectedReviewedDigest = applying ? receipt.candidateFeesDigest : receipt.sourceFeesDigest;
            const hasMainProfiles = hasRateProfilesTable(db);
            const mainJoin = hasMainProfiles ? 'LEFT JOIN main.rate_profiles mrp ON mrp.ref = m.unit_price' : '';
            const mainPrice = hasMainProfiles ? 'COALESCE(mrp.unit_price, m.unit_price)' : 'm.unit_price';
            const diffCountRow = db.prepare(`
                SELECT (
                    SELECT COUNT(*) FROM main.rate_locks m ${mainJoin} LEFT JOIN reviewed.rate_locks r ON r.event_key=m.event_key
                    WHERE r.event_key IS NULL OR r.usd <> m.usd OR r.unit_price <> ${mainPrice}
                ) + (
                    SELECT COUNT(*) FROM reviewed.rate_locks r LEFT JOIN main.rate_locks m ON m.event_key=r.event_key
                    WHERE m.event_key IS NULL
                ) AS n
            `).get() as { n?: unknown } | undefined;
            const hasRateLockDiff = Number(diffCountRow?.n ?? 0) > 0;

            db.exec('BEGIN IMMEDIATE;');
            if (hasRateLockDiff) {
                db.exec('DELETE FROM rate_locks;');
                if (hasMainProfiles) {
                    const encoder = createRateProfileEncoder(db);
                    const insLock = db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)');
                    for (const row of db.prepare('SELECT event_key,unit_price,usd FROM reviewed.rate_locks').iterate() as Iterable<{ event_key?: unknown; unit_price?: unknown; usd?: unknown }>) {
                        insLock.run(String(row.event_key), encoder.encode(String(row.unit_price)), Number(row.usd));
                    }
                } else {
                    db.exec('INSERT INTO rate_locks SELECT * FROM reviewed.rate_locks;');
                }
                db.exec("INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),0); DELETE FROM ledger_meta WHERE key='rates_reconciled_rev';");
            }
            const appliedFeesDigest = hasRateLockDiff ? feesDigest(db) : currentFeesDigest;
            if (typeof expectedReviewedDigest === 'string' && expectedReviewedDigest.length > 0 && appliedFeesDigest !== expectedReviewedDigest) {
                throw Error(bt('revalue.err.restore_path_invalid'));
            }
            nextJournal = {
                previewId,
                phase,
                sourceRevision: currentRev,
                sourceFeesDigest: receipt.sourceFeesDigest,
                appliedFeesDigest,
                appliedRateDigest: applying
                    ? (hasRateLockDiff ? prepareAppliedMirror() : sourceRateDigest)
                    : (appliedRateDigest ?? sourceRateDigest),
                completedAt: new Date().toISOString(),
            };
            if (currentRateMirrorDigest(ratesPath) !== diskDigest) throw rejectRateDrift();
            db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(JSON.stringify(nextJournal));
            db.exec('COMMIT;');
        } catch (error) {
            safeRollback(db);
            throw error;
        } finally {
            try { db.exec('DETACH DATABASE reviewed'); } catch {}
        }
    }

    const targetDigest = applying ? nextJournal.appliedRateDigest : sourceRateDigest;
    const verifyDisk = () => {
        const current = currentRateMirrorDigest(ratesPath);
        if (current !== diskDigest && current !== targetDigest) throw rejectRateDrift();
    };
    verifyDisk();
    if (diskDigest !== targetDigest) {
        if (mirrorBytes) replaceFile(ratesPath, mirrorBytes, verifyDisk);
        else if (mirrorBytes === null) {
            try { unlinkSync(ratesPath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        } else {
            throw rejectRateDrift();
        }
    }
    if (currentRateMirrorDigest(ratesPath) !== targetDigest) throw rejectRateDrift();
    replaceFile(receiptPath, JSON.stringify({ ...receipt, ...nextJournal }, null, 2));
    removeReceiptTemps(reviews, previewId);
    const settledJournal: RevalueJournal = { ...nextJournal, settled: true };
    db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(JSON.stringify(settledJournal));
    return {
        before: receipt.before,
        after: applying ? receipt.after : receipt.before,
        previewId,
        backupPath: receipt.backup,
        message: applying ? bt('revalue.msg.applied') : bt('revalue.msg.restored'),
    };
}
