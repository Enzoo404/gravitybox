import type { DatabaseSync } from 'node:sqlite';
import {
    closeSync,
    existsSync,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    readdirSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AggregateOptions } from '../usage-aggregate.js';
import { bt } from '../i18n.js';
import {
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
} from './ledger-storage.js';

export type RevalueMode = 'force_all' | 'unpriced_only' | 'conflicting_legacy_only';

export type RevalueLedgerOptions = AggregateOptions & {
    action: 'preview' | 'apply' | 'restore';
    mode?: RevalueMode;
    targetEventKeys?: ReadonlyArray<string>;
    previewId?: string;
    confirmed?: boolean;
};

export interface RevalueJournal {
    previewId: string;
    phase: 'applied' | 'restored';
    sourceRevision: number;
    sourceFeesDigest: string;
    appliedFeesDigest: string;
    appliedRateDigest?: string | null;
    completedAt: string;
    settled?: boolean;
}

export interface RevalueReceipt {
    schema: number;
    previewId: string;
    phase?: 'preview' | 'applied' | 'restored';
    sourceRevision: number;
    sourceFeesDigest: string;
    candidateFeesDigest?: string;
    appliedFeesDigest?: string;
    rateDigest: string | null;
    appliedRateDigest?: string | null;
    priceDigest: string;
    backup: string;
    candidate: string;
    mode?: RevalueMode;
    approvedTargetKeys?: string[];
    before: number;
    after: number;
    changedCount?: number;
    unverifiableCount?: number;
    samples?: Array<{ key: string; before: number | null; after: number | null }>;
    requiresConfirmation?: boolean;
    completedAt?: string;
    settled?: boolean;
}

const REVALUE_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function renameFileSyncWithRetry(src: string, dest: string, beforeReplace?: () => void): void {
    const maxRetries = process.platform === 'win32' ? 6 : 0;
    const sleepBuf = maxRetries > 0 ? new Int32Array(new SharedArrayBuffer(4)) : null;
    for (let attempt = 0; ; attempt++) {
        beforeReplace?.();
        try {
            renameSync(src, dest);
            return;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (attempt >= maxRetries || !code || !REVALUE_RETRYABLE_RENAME_CODES.has(code)) {
                throw error;
            }
            if (sleepBuf) Atomics.wait(sleepBuf, 0, 0, Math.min(200, 20 * (2 ** attempt)));
        }
    }
}

export function revalueDigest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function feesDigest(db: DatabaseSync): string {
    const hash = createHash('sha256');
    const hasProfiles = hasRateProfilesTable(db);
    const joinSql = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    for (const row of db.prepare(`SELECT l.event_key,${priceExpr} AS unit_price,l.usd FROM rate_locks l ${joinSql} ORDER BY l.event_key`).iterate()) {
        hash.update(JSON.stringify([row.event_key, row.unit_price, row.usd])).update('\n');
    }
    return hash.digest('hex');
}

export function ledgerRevision(db: DatabaseSync): number {
    return Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n);
}

const MAX_LEGACY_RATES_JSON_BYTES = 64 * 1024 * 1024;

export function readRateMirror(path: string): Buffer | null {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    const mismatchedFile = () => Error(bt('ledger.err.file_identity_mismatch'));
    if (!stat.isFile() || stat.isSymbolicLink()) throw mismatchedFile();
    let fd: number;
    try { fd = openSync(path, 'r'); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    try {
        const current = fstatSync(fd);
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) throw mismatchedFile();
        if (current.size > MAX_LEGACY_RATES_JSON_BYTES) throw Error(bt('ledger.err.legacy_rates_budget'));
        const bytes = Buffer.allocUnsafe(current.size);
        let offset = 0;
        while (offset < bytes.length) {
            const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
            if (read === 0) throw mismatchedFile();
            offset += read;
        }
        const after = fstatSync(fd);
        if (after.size > MAX_LEGACY_RATES_JSON_BYTES) throw Error(bt('ledger.err.legacy_rates_budget'));
        if (after.size !== current.size || after.mtimeMs !== current.mtimeMs) throw mismatchedFile();
        return bytes;
    } finally {
        closeSync(fd);
    }
}

export function rateMirrorDigest(bytes: Buffer | null): string | null {
    return bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
}

export function currentRateMirrorDigest(path: string): string | null {
    return rateMirrorDigest(readRateMirror(path));
}

export function serializeRateLocks(db: DatabaseSync): Buffer {
    const profiles: unknown[] = [];
    const profileMap = new Map<string, number>();
    const entries: Record<string, { usd: number; p: number }> = Object.create(null);
    const hasProfiles = hasRateProfilesTable(db);
    const joinSql = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    for (const row of db.prepare(`SELECT l.event_key, ${priceExpr} AS unit_price, l.usd FROM rate_locks l ${joinSql} ORDER BY l.event_key`).iterate() as Iterable<{ event_key?: unknown; unit_price?: unknown; usd?: unknown }>) {
        const unitRaw = String(row.unit_price);
        let idx = profileMap.get(unitRaw);
        if (idx === undefined) {
            idx = profiles.length;
            profileMap.set(unitRaw, idx);
            profiles.push(JSON.parse(unitRaw));
        }
        entries[String(row.event_key)] = { usd: Number(row.usd), p: idx };
    }
    return Buffer.from(JSON.stringify({ version: 1, profiles, entries }) + '\n');
}

export function replaceFile(path: string, bytes: string | Buffer, beforeReplace?: () => void): void {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
        renameFileSyncWithRetry(tmp, path, beforeReplace);
    } finally {
        try { unlinkSync(tmp); } catch {}
    }
}

export function writeRateLocksJsonMirror(db: DatabaseSync, ratesPath: string): void {
    replaceFile(ratesPath, serializeRateLocks(db));
}

export function removeReceiptTemps(reviews: string, id?: string): void {
    try {
        for (const name of readdirSync(reviews)) {
            const match = name.match(/^([0-9a-f-]{36})\.json\..+\.tmp$/i);
            if (match && (!id || match[1] === id)) {
                try { unlinkSync(join(reviews, name)); } catch {}
            }
        }
    } catch {}
}

export const MAX_RATE_LOCKS_JSON_MIRROR_ROWS = 50_000;

export function syncRateLocksJsonMirrorBounded(db: DatabaseSync, ratesPath: string): boolean {
    const lockCount = Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n ?? 0);
    if (lockCount > MAX_RATE_LOCKS_JSON_MIRROR_ROWS) {
        return false;
    }
    writeRateLocksJsonMirror(db, ratesPath);
    return true;
}

export function verifyDbLocksMatchSnapshot(
    db: DatabaseSync,
    snapshotPath: string,
    companionDeletePath?: string,
): boolean {
    if (!existsSync(snapshotPath)) return false;
    const hasCompanion = Boolean(companionDeletePath && existsSync(companionDeletePath));
    const alias = 'chk_snap';
    const bkAlias = 'chk_bk';
    db.exec(`ATTACH DATABASE '${snapshotPath.replace(/'/g, "''")}' AS ${alias}`);
    if (hasCompanion) {
        db.exec(`ATTACH DATABASE '${companionDeletePath!.replace(/'/g, "''")}' AS ${bkAlias}`);
    }
    try {
        const hasMainProfiles = hasRateProfilesTable(db);
        const mainJoin = hasMainProfiles ? 'LEFT JOIN main.rate_profiles mrp ON mrp.ref = m.unit_price' : '';
        const mainPrice = hasMainProfiles ? 'COALESCE(mrp.unit_price, m.unit_price)' : 'm.unit_price';
        const mismatch = db.prepare(`
            SELECT 1 AS hit FROM ${alias}.rate_locks s
            LEFT JOIN main.rate_locks m ON m.event_key = s.event_key
            ${mainJoin}
            WHERE m.event_key IS NULL OR m.usd <> s.usd OR ${mainPrice} <> s.unit_price
            LIMIT 1
        `).get() as { hit?: unknown } | undefined;
        if (mismatch?.hit) return false;
        if (hasCompanion) {
            const staleRestored = db.prepare(`
                SELECT 1 AS hit FROM ${bkAlias}.rate_locks b
                LEFT JOIN ${alias}.rate_locks s ON s.event_key = b.event_key
                JOIN main.rate_locks m ON m.event_key = b.event_key
                WHERE s.event_key IS NULL
                LIMIT 1
            `).get() as { hit?: unknown } | undefined;
            if (staleRestored?.hit) return false;
        }
        return true;
    } finally {
        if (hasCompanion) {
            try { db.exec(`DETACH DATABASE ${bkAlias}`); } catch {}
        }
        try { db.exec(`DETACH DATABASE ${alias}`); } catch {}
    }
}
