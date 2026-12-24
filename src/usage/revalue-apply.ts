import type { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bt } from '../i18n.js';
import {
    MAX_RATE_LOCKS_JSON_MIRROR_ROWS,
    feesDigest,
    ledgerRevision,
    removeReceiptTemps,
    replaceFile,
    verifyDbLocksMatchSnapshot,
    writeRateLocksJsonMirror,
    type RevalueJournal,
    type RevalueReceipt,
} from './revalue-mirror.js';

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
