import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicJson } from './files.js';
import { bt } from './i18n.js';
import { atomicRenameWithRetry, isOwnedByCurrentUser, pathsEqual, safeOpenFlagsNoFollow } from './platform/index.js';
export interface JournalMove {
    from: string;
    to: string;
    kind?: 'file' | 'directory';
    identity?: string;
    destIdentity?: string;
    initialDestIdentity?: string;
    size?: number;
    digest?: string;
    digestPrecision?: 'full' | 'partial';
}
interface MoveTransaction {
    phase: 'prepared' | 'committed' | 'rolled-back' | 'recovery-required';
    purpose: 'clear' | 'restore';
    moves: JournalMove[];
}
export type MaintenanceManifest = Record<string, unknown> & {
    transaction?: MoveTransaction;
    clearEvidence?: { moves: JournalMove[] };
};
export type JournalMoveFn = (from: string, to: string) => Promise<void>;

const LEGACY_INLINE_HASH_BYTES = 4 * 1024 * 1024;
const STREAM_HASH_CHUNK_BYTES = 256 * 1024;
const LEGACY_INLINE_DIR_ENTRIES = 5000;

async function defaultMovePath(from: string, to: string): Promise<void> {
    await atomicRenameWithRetry(from, to, { allowCrossDevice: true });
}

/** Stream full SHA-256 over the entire file in bounded chunks so large files never suffer blind spots outside sample windows. */
async function hashFileContent(filePath: string, size: number, expectedIdentity?: { dev: number; ino: number }): Promise<string> {
    const hash = createHash('sha256');
    hash.update(`file:${size}:`);
    if (size === 0) {
        return hash.digest('hex');
    }
    const fh = await open(filePath, safeOpenFlagsNoFollow());
    try {
        const fst = await fh.stat();
        if (!fst.isFile() || (expectedIdentity && (fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino))) {
            throw Error(bt('maintenance.journal.err.path_changed_during'));
        }
        const chunkBuf = Buffer.allocUnsafe(Math.min(STREAM_HASH_CHUNK_BYTES, size));
        let offset = 0;
        while (offset < size) {
            const toRead = Math.min(chunkBuf.length, size - offset);
            const { bytesRead } = await fh.read(chunkBuf, 0, toRead, offset);
            if (bytesRead <= 0) break;
            hash.update(chunkBuf.subarray(0, bytesRead));
            offset += bytesRead;
        }
        if (offset !== size) {
            throw Error(bt('maintenance.journal.err.path_changed_during'));
        }
    } finally {
        try {
            await fh.close();
        } catch {}
    }
    return hash.digest('hex');
}

export async function computePathFingerprint(targetPath: string): Promise<{ size: number; digest: string; precision: 'full' | 'partial'; kind: 'file' | 'directory' } | null> {
    let rootStat;
    try {
        rootStat = await lstat(targetPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
    if (rootStat.isSymbolicLink()) {
        throw Error(bt('maintenance.journal.err.symlink'));
    }
    if (rootStat.isFile()) {
        return {
            size: rootStat.size,
            digest: await hashFileContent(targetPath, rootStat.size, { dev: rootStat.dev, ino: rootStat.ino }),
            precision: 'full',
            kind: 'file',
        };
    }
    if (!rootStat.isDirectory()) {
        return null;
    }
    let totalBytes = 0;
    let count = 0;
    // Keep legacy in-memory entry list for small directories (<=4 MiB and <=5000 entries) so
    // existing snapshots created by earlier versions remain byte-for-byte digest-compatible;
    // seamlessly switch to O(1)-memory streaming full SHA-256 digest above either threshold
    // with zero truncation and full per-file content verification.
    let legacyEntries: string[] | null = [];
    const streamHash = createHash('sha256');
    streamHash.update('dir-stream-v1:\n');

    const stack: Array<{ dir: string; relPrefix: string }> = [{ dir: targetPath, relPrefix: '' }];
    while (stack.length > 0) {
        const current = stack.pop()!;
        const names = (await readdir(current.dir)).sort();
        const childDirs: Array<{ dir: string; relPrefix: string }> = [];
        for (const name of names) {
            count += 1;
            const full = join(current.dir, name);
            const rel = current.relPrefix ? `${current.relPrefix}/${name}` : name;
            const st = await lstat(full);
            if (st.isSymbolicLink()) {
                throw Error(bt('maintenance.journal.err.symlink'));
            }
            let line: string;
            if (st.isDirectory()) {
                line = `d:${rel}`;
                childDirs.push({ dir: full, relPrefix: rel });
            } else if (st.isFile()) {
                totalBytes += st.size;
                const fileDigest = await hashFileContent(full, st.size, { dev: st.dev, ino: st.ino });
                line = `f:${rel}:${st.size}:${fileDigest}`;
            } else {
                line = `o:${rel}`;
            }
            streamHash.update(line).update('\n');
            if (legacyEntries !== null) {
                if (count > LEGACY_INLINE_DIR_ENTRIES || totalBytes > LEGACY_INLINE_HASH_BYTES) {
                    legacyEntries = null;
                } else {
                    legacyEntries.push(line);
                }
            }
        }
        // Push subdirectories in reverse lexical order so iterative DFS matches recursive order.
        for (let i = childDirs.length - 1; i >= 0; i -= 1) {
            stack.push(childDirs[i]!);
        }
    }

    if (legacyEntries !== null) {
        const legacyHash = createHash('sha256');
        legacyHash.update(`dir:${totalBytes}:${legacyEntries.length}:`);
        for (const line of legacyEntries) {
            legacyHash.update(line).update('\n');
        }
        return { size: totalBytes, digest: legacyHash.digest('hex'), precision: 'full', kind: 'directory' };
    }
    streamHash.update(`end:${totalBytes}:${count}\n`);
    return { size: totalBytes, digest: streamHash.digest('hex'), precision: 'full', kind: 'directory' };
}

async function identity(path: string): Promise<string | null> {
    try {
        const stat = await (process.platform === 'win32' ? lstat(path, { bigint: true }) : lstat(path));
        if (stat.isSymbolicLink())
            throw Error(bt('maintenance.journal.err.symlink'));
        return `${stat.dev}:${stat.ino}`;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return null;
        throw error;
    }
}
async function persistDirectories(...paths: string[]) {
    const ignoredCodes = new Set(['EINVAL', 'ENOTSUP', 'EPERM', 'EACCES', 'EISDIR', 'EBADF', 'ENOENT']);
    for (const path of new Set(paths.map(dirname))) {
        let handle;
        try {
            handle = await open(path, 'r');
            await handle.sync();
        }
        catch (error) {
            if (!ignoredCodes.has((error as NodeJS.ErrnoException).code ?? ''))
                throw error;
        }
        finally {
            await handle?.close().catch(() => {});
        }
    }
}
/** Roll back only exact objects moved by this transaction; never overwrite a regenerated path. */
export async function reconcileMoves(
    path: string,
    manifest: MaintenanceManifest,
    guard: (move: JournalMove) => Promise<void>,
    moveImpl: JournalMoveFn = defaultMovePath
): Promise<boolean> {
    const transaction = manifest.transaction;
    if (!transaction || ['committed', 'rolled-back'].includes(transaction.phase))
        return false;
    let complete = true;
    const moves = transaction.moves;
    for (let idx = moves.length - 1; idx >= 0; idx -= 1) {
        const move = moves[idx]!;
        try {
            await guard(move);
            const [from, to] = await Promise.all([identity(move.from), identity(move.to)]);
            if (from === move.identity && to === null)
                continue;
            if (from !== null && to !== null) {
                // If move.to still holds the exact pre-transaction object scheduled to be displaced
                // by an earlier move (whose displacement destination does not yet exist), this move
                // could never have started — safe to skip even for large directories or identical files.
                const priorDisplace = moves.slice(0, idx).find(prev =>
                    pathsEqual(prev.from, move.to) && prev.identity === to
                );
                if (
                    from === move.identity &&
                    move.destIdentity === undefined &&
                    typeof move.initialDestIdentity === 'string' &&
                    to === move.initialDestIdentity &&
                    priorDisplace !== undefined &&
                    (await identity(priorDisplace.to)) === null
                ) {
                    continue;
                }
                // 7-02: 跨盘移动已落盘目的副本但删源中途失败时，源目录根 inode 可能未变但内部已残缺。
                // 仅当源对象 identity 未变、完整内容指纹严格匹配且目的端不是本次移动副本（如移动前已有外部占位文件）时，
                // 才说明源端从未受损可安全跳过；否则必须标记 recovery-required 并保留副本。
                const fromFp = (typeof move.size === 'number' && typeof move.digest === 'string')
                    ? await computePathFingerprint(move.from)
                    : null;
                const sourceIntact = Boolean(
                    from === move.identity &&
                    move.digestPrecision !== 'partial' &&
                    fromFp &&
                    fromFp.precision === 'full' &&
                    fromFp.size === move.size &&
                    fromFp.digest === move.digest
                );
                if (sourceIntact) {
                    const toFp = (typeof move.size === 'number' && typeof move.digest === 'string')
                        ? await computePathFingerprint(move.to)
                        : null;
                    const toLooksLikeOurCopy = Boolean(
                        (typeof move.destIdentity === 'string' && to === move.destIdentity) ||
                        (toFp && toFp.size === move.size && toFp.digest === move.digest)
                    );
                    if (!toLooksLikeOurCopy) {
                        continue;
                    }
                }
                complete = false;
                continue;
            }
            if (
                from !== null &&
                to === null &&
                move.digestPrecision !== 'partial' &&
                typeof move.size === 'number' &&
                typeof move.digest === 'string'
            ) {
                const fromFp = await computePathFingerprint(move.from);
                if (fromFp && fromFp.precision === 'full' && fromFp.size === move.size && fromFp.digest === move.digest) {
                    move.identity = from;
                    continue;
                }
            }
            let matchesDest = to !== null && (
                to === move.identity ||
                (typeof move.destIdentity === 'string' && to === move.destIdentity)
            );
            if (
                !matchesDest &&
                from === null &&
                to !== null &&
                move.destIdentity === undefined &&
                move.digestPrecision !== 'partial' &&
                typeof move.size === 'number' &&
                typeof move.digest === 'string'
            ) {
                const toFp = await computePathFingerprint(move.to);
                if (toFp && toFp.precision === 'full' && toFp.size === move.size && toFp.digest === move.digest) {
                    move.destIdentity = to;
                    matchesDest = true;
                }
            }
            if (from !== null || !matchesDest) {
                complete = false;
                continue;
            }
            await mkdir(dirname(move.from), { recursive: true });
            await moveImpl(move.to, move.from);
            const restoredFromId = await identity(move.from);
            if (restoredFromId && restoredFromId !== move.identity) {
                move.identity = restoredFromId;
            }
            await persistDirectories(move.to, move.from);
        }
        catch {
            complete = false;
        }
    }
    transaction.phase = complete ? 'rolled-back' : 'recovery-required';
    await atomicJson(path, manifest);
    if (!complete)
        throw Error(bt('maintenance.journal.err.reconcile_blocked'));
    return true;
}
export async function executeMoves(
    path: string,
    manifest: MaintenanceManifest,
    moves: JournalMove[],
    guard: (move: JournalMove) => Promise<void>,
    committedPatch: Record<string, unknown> = {},
    persist = atomicJson,
    moveImpl: JournalMoveFn = defaultMovePath
): Promise<void> {
    const simulated = new Map<string, string | null>();
    for (const move of moves)
        for (const targetPath of [move.from, move.to]) {
            if (!simulated.has(targetPath))
                simulated.set(targetPath, await identity(targetPath));
        }
    const initialDiskIds = new Map(simulated);
    for (const move of moves) {
        await guard(move);
        const source = simulated.get(move.from);
        if (!source || simulated.get(move.to) !== null)
            throw Error(bt('maintenance.journal.err.path_changed_before'));
        move.identity = source;
        const initialDest = initialDiskIds.get(move.to);
        if (initialDest) {
            move.initialDestIdentity = initialDest;
        }
        const fp = await computePathFingerprint(move.from);
        if (fp) {
            move.kind = fp.kind;
            move.size = fp.size;
            move.digest = fp.digest;
            move.digestPrecision = fp.precision;
        }
        simulated.set(move.from, null);
        simulated.set(move.to, source);
    }
    const purpose: 'clear' | 'restore' = committedPatch.restoredAt ? 'restore' : 'clear';
    if (purpose === 'clear') {
        manifest.clearEvidence = { moves: moves.map(m => ({ ...m })) };
    } else if (!manifest.clearEvidence && manifest.transaction?.purpose === 'clear' && manifest.transaction.phase === 'committed') {
        manifest.clearEvidence = { moves: manifest.transaction.moves.map(m => ({ ...m })) };
    }
    manifest.transaction = { phase: 'prepared', purpose, moves };
    // Durable write-ahead plan covers crashes after rename but before the next status write.
    await persist(path, manifest);
    try {
        for (const move of moves) {
            await guard(move);
            if (await identity(move.from) !== move.identity || await identity(move.to) !== null)
                throw Error(bt('maintenance.journal.err.path_changed_during'));
            await mkdir(dirname(move.to), { recursive: true, mode: 0o700 });
            await moveImpl(move.from, move.to);
            const movedDestId = await identity(move.to);
            if (movedDestId && movedDestId !== move.identity) {
                move.destIdentity = movedDestId;
                await persist(path, manifest);
            }
            await persistDirectories(move.from, move.to);
        }
        await persist(path, { ...manifest, ...committedPatch, transaction: { ...manifest.transaction, phase: 'committed' } });
    }
    catch (error) {
        try {
            await reconcileMoves(path, manifest, guard, moveImpl);
        }
        catch {
            throw Error(bt('maintenance.journal.err.incomplete_recovery'));
        }
        throw error;
    }
}
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

export async function readMaintenanceManifest(path: string): Promise<MaintenanceManifest> {
    const lst = await lstat(path);
    if (!lst.isFile() || lst.isSymbolicLink() || !isOwnedByCurrentUser(lst) || lst.size > MAX_MANIFEST_BYTES) {
        throw Error(bt('maintenance.journal.err.manifest_identity'));
    }
    let raw: string;
    let fh;
    try {
        fh = await open(path, safeOpenFlagsNoFollow());
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
            throw Error(bt('maintenance.journal.err.manifest_identity'));
        }
        throw error;
    }
    try {
        const st = await fh.stat();
        const identityChanged =
            process.platform !== 'win32' && (st.dev !== lst.dev || st.ino !== lst.ino);
        if (!st.isFile() || !isOwnedByCurrentUser(st) || st.size > MAX_MANIFEST_BYTES || identityChanged) {
            throw Error(bt('maintenance.journal.err.manifest_identity'));
        }
        raw = (await fh.readFile()).toString('utf8');
    } finally {
        try {
            await fh.close();
        } catch {}
    }
    const manifest = JSON.parse(raw) as MaintenanceManifest;
    const validateMoves = (rawMoves: unknown): boolean =>
        Array.isArray(rawMoves) &&
        !rawMoves.some(move =>
            !move ||
            typeof move !== 'object' ||
            typeof (move as JournalMove).from !== 'string' ||
            typeof (move as JournalMove).to !== 'string' ||
            !/^\d+:\d+$/.test((move as JournalMove).identity ?? '') ||
            ((move as JournalMove).kind !== undefined && (move as JournalMove).kind !== 'file' && (move as JournalMove).kind !== 'directory') ||
            ((move as JournalMove).destIdentity !== undefined && (typeof (move as JournalMove).destIdentity !== 'string' || !/^\d+:\d+$/.test((move as JournalMove).destIdentity!))) ||
            ((move as JournalMove).initialDestIdentity !== undefined && (typeof (move as JournalMove).initialDestIdentity !== 'string' || !/^\d+:\d+$/.test((move as JournalMove).initialDestIdentity!))) ||
            ((move as JournalMove).size !== undefined && (typeof (move as JournalMove).size !== 'number' || !Number.isSafeInteger((move as JournalMove).size) || (move as JournalMove).size! < 0)) ||
            ((move as JournalMove).digest !== undefined && (typeof (move as JournalMove).digest !== 'string' || !/^[a-f0-9]{64}$/.test((move as JournalMove).digest!)))
        );
    if (manifest.transaction && (!['prepared', 'committed', 'rolled-back', 'recovery-required'].includes(manifest.transaction.phase) || !validateMoves(manifest.transaction.moves)))
        throw Error(bt('maintenance.journal.err.manifest_invalid'));
    if (manifest.clearEvidence !== undefined && (!manifest.clearEvidence || typeof manifest.clearEvidence !== 'object' || !validateMoves(manifest.clearEvidence.moves)))
        throw Error(bt('maintenance.journal.err.manifest_invalid'));
    return manifest;
}
