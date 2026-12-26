import { lstat, open, readdir, mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  executeMoves,
  reconcileMoves,
  readMaintenanceManifest,
  type JournalMove,
  type MaintenanceManifest,
} from './maintenance-journal.js';
import {
  ALL_ALLOWED_CACHE_NAMES,
  STATEFUL_CACHE_NAMES,
  getCacheMetadata,
  isStrictSubpath,
  type CacheMaintenanceOptions,
  type InspectedCacheEntry,
  type SubTargetSpec,
} from './maintenance-catalog.js';
import { bt } from './i18n.js';
import { isOwnedByCurrentUser, moveToSystemTrash, pathsEqual, safeOpenFlagsNoFollow } from './platform/index.js';
import {
  reverifySnapshotSourceBeforeMove,
  verifySnapshotIntegrity,
  type SnapshotIntegrityStatus,
  type SnapshotIntegrityTarget,
} from './maintenance-integrity.js';
import { SQLITE_SIDECAR_SUFFIXES, inspectReadOnlyPaths } from './maintenance-discovery.js';
import {
  assertSafeDirectoryChain,
  collectSupersededFallbackSnapshots,
  extractExpectedSidecars,
  formatClearedBytesLabel,
  hasAllExpectedSidecarsPresent,
  hasForbiddenRelativeSegment,
  isAllowedMaintenanceEntryPath,
  isSqliteSidecarTarget,
  isTrashPermissionError,
  type ManifestMovedRecord,
  type ManifestSidecarRef,
} from './maintenance-safety.js';

export interface MaintenanceVaultHost {
  readonly profile: string;
  readonly trash: string;
  readonly useSystemTrash: boolean;
  readonly options: CacheMaintenanceOptions;
  officialAgentDir?(): string | undefined;
  fallbackTrashDir(): string;
  candidateTrashDirs(): string[];
  resolveAllowedOwnerRoot(candidatePath: string): string | undefined;
  guardHostStoppedForMutation(
    runningErrorKey: 'maintenance.err.quit_before_clear' | 'maintenance.err.quit_before_restore' | 'maintenance.err.quit_before_recovery'
  ): Promise<void>;
  guardJournalMove(snapshot: string, move: JournalMove): Promise<void>;
  inspectSingleProfileItem(name: string): Promise<InspectedCacheEntry>;
  inspectMultiTargetItem(
    name: string,
    candidates: SubTargetSpec[],
    options?: { dynamicSubtitle?: string; itemCount?: number }
  ): Promise<InspectedCacheEntry>;
  clearCachedProtectedSummary(): void;
}

export async function listSnapshotHistory(host: MaintenanceVaultHost) {
  const snapshots: Array<{
    id: string;
    at: string;
    timestamp: number;
    totalBytes: number;
    fileCount: number;
    items: string[];
    itemTitles: string[];
    movedCount: number;
    restorable: boolean;
    integrityStatus?: SnapshotIntegrityStatus;
    integrityReason?: string;
    interrupted: boolean;
    snapshotPath: string;
    restoredAt?: string;
  }> = [];

  const discovered: Array<{ vaultRoot: string; id: string; numericTs: number }> = [];
  const seenIds = new Set<string>();
  for (const vaultRoot of host.candidateTrashDirs()) {
    let names: string[];
    try {
      names = await readdir(vaultRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || isTrashPermissionError(error)) continue;
      throw error;
    }
    for (const name of names) {
      const m = name.match(/^GravityBox-缓存-(\d+)$/);
      if (!m || seenIds.has(name)) continue;
      seenIds.add(name);
      discovered.push({ vaultRoot, id: name, numericTs: Number(m[1]) || 0 });
    }
  }
  discovered.sort((a, b) => b.numericTs - a.numericTs || b.id.localeCompare(a.id));

  for (const { vaultRoot, id, numericTs } of discovered.slice(0, 8)) {
    const dir = join(vaultRoot, id);
    try {
      const st = await lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) continue;
      const manifestFilePath = join(dir, '恢复清单.json');
      const mlst = await lstat(manifestFilePath);
      if (mlst.isSymbolicLink() || !mlst.isFile() || !isOwnedByCurrentUser(mlst) || mlst.size > 2 * 1024 * 1024) continue;
      let manifestRaw: string;
      const mfh = await open(manifestFilePath, safeOpenFlagsNoFollow());
      try {
        const mst = await mfh.stat();
        const manifestIdentityChanged =
          process.platform !== 'win32' && (mst.dev !== mlst.dev || mst.ino !== mlst.ino);
        if (!mst.isFile() || !isOwnedByCurrentUser(mst) || mst.size > 2 * 1024 * 1024 || manifestIdentityChanged) continue;
        manifestRaw = (await mfh.readFile()).toString('utf8');
      } finally {
        try {
          await mfh.close();
        } catch {}
      }
      const manifest = JSON.parse(manifestRaw) as MaintenanceManifest;
      const pendingRecovery = manifest.transaction ? ['prepared', 'recovery-required'].includes(manifest.transaction.phase) : false;
      const rolledBack = manifest.transaction?.phase === 'rolled-back' && manifest.transaction.purpose !== 'restore';
      const moved: ManifestMovedRecord[] = Array.isArray(manifest.moved) ? (manifest.moved as ManifestMovedRecord[]) : [];
      const logicalSet = new Set<string>();
      const integrityTargets: SnapshotIntegrityTarget[] = [];
      let restorableCount = 0;
      let fallbackBytes = 0;
      let fallbackFiles = 0;
      let hasOutOfBoundsTarget = false;
      for (const m of moved) {
        const toPath = typeof m?.to === 'string' ? m.to : '';
        const fromPath = typeof m?.from === 'string' ? m.from : '';
        const logicalName = typeof m?.entryName === 'string' && m.entryName
          ? m.entryName
          : (toPath ? basename(toPath) : '');
        if (logicalName) logicalSet.add(logicalName);
        if (toPath && !manifest.restoredAt) {
          const isSchemaV2 = manifest.schema === 2;
          const expectedV1From = !isSchemaV2 && logicalName ? join(host.profile, logicalName) : '';
          const expectedSidecars = extractExpectedSidecars(manifest, m, {
            expectedFrom: isSchemaV2 ? fromPath || undefined : expectedV1From || undefined,
          });
          const sidecarOutOfBounds = expectedSidecars.some(sc => {
            if (!isStrictSubpath(dir, sc.to)) return true;
            const targetBaseFrom = isSchemaV2 ? fromPath : expectedV1From;
            if (!targetBaseFrom) return true;
            return (
              !pathsEqual(sc.from, `${targetBaseFrom}${sc.suffix}`) ||
              !pathsEqual(dirname(sc.from), dirname(targetBaseFrom))
            );
          });
          const rawSidecarsSuspicious =
            Array.isArray(m.sidecars) && m.sidecars.length > expectedSidecars.length;
          const agentDir = host.officialAgentDir?.() ?? (host.options.geminiDir ? join(host.options.geminiDir, 'antigravity') : undefined);
          const ownerRoot = fromPath ? host.resolveAllowedOwnerRoot(fromPath) : undefined;
          const schemaV2PathInvalid =
            isSchemaV2 &&
            (!ownerRoot ||
              !isAllowedMaintenanceEntryPath(logicalName, ownerRoot, fromPath, {
                profile: host.profile,
                agentDir,
              }));
          const schemaV1PathInvalid =
            !isSchemaV2 &&
            Boolean(
              !expectedV1From ||
                !pathsEqual(toPath, join(dir, logicalName)) ||
                (fromPath && !pathsEqual(fromPath, expectedV1From)),
            );
          if (
            !isStrictSubpath(dir, toPath) ||
            sidecarOutOfBounds ||
            rawSidecarsSuspicious ||
            schemaV2PathInvalid ||
            schemaV1PathInvalid
          ) {
            hasOutOfBoundsTarget = true;
            continue;
          }
          integrityTargets.push({
            from: fromPath,
            to: toPath,
            requiredSidecars: expectedSidecars,
          });
          try {
            const targetStat = await lstat(toPath);
            if (!targetStat.isSymbolicLink() && isOwnedByCurrentUser(targetStat) && (targetStat.isDirectory() || targetStat.isFile())) {
              const sidecarsIntact = await hasAllExpectedSidecarsPresent(manifest, m);
              if (sidecarsIntact) {
                restorableCount++;
              }
              if (typeof manifest.totalBytes !== 'number') {
                const stats = await inspectReadOnlyPaths([toPath], 10000, 600);
                fallbackBytes += stats.bytes;
                fallbackFiles += stats.fileCount;
              }
            }
          } catch {}
        }
      }
      let integrityStatus: SnapshotIntegrityStatus | undefined;
      let integrityReason: string | undefined;
      const structurallyRestorable = !hasOutOfBoundsTarget && !rolledBack && !manifest.interrupted && !manifest.restoredAt && restorableCount > 0 && restorableCount === moved.length;
      if (hasOutOfBoundsTarget) {
        integrityStatus = 'corrupted';
        integrityReason = 'snapshot target path escapes snapshot directory';
      } else if (!pendingRecovery && structurallyRestorable) {
        const report = await verifySnapshotIntegrity(manifest, integrityTargets);
        integrityStatus = report.status;
        integrityReason = report.reason;
      }
      const items = Array.from(logicalSet);
      const itemTitles = items.map(k => getCacheMetadata(k)?.title ?? k);
      const atStr = typeof manifest.at === 'string' ? manifest.at : '';
      const timestamp = numericTs || Date.parse(atStr) || 0;
      snapshots.push({
        id,
        at: atStr || new Date(timestamp).toISOString(),
        timestamp: Math.floor(timestamp / 1000),
        totalBytes: typeof manifest.totalBytes === 'number' ? manifest.totalBytes : fallbackBytes,
        fileCount: typeof manifest.fileCount === 'number' ? manifest.fileCount : fallbackFiles,
        items,
        itemTitles,
        movedCount: items.length || moved.length,
        restorable: pendingRecovery || (structurallyRestorable && integrityStatus === 'verified'),
        ...(integrityStatus ? { integrityStatus } : {}),
        ...(integrityReason ? { integrityReason } : {}),
        interrupted: manifest.interrupted === true || pendingRecovery,
        snapshotPath: dir,
        ...(typeof manifest.restoredAt === 'string' ? { restoredAt: manifest.restoredAt } : {}),
      });
    } catch {}
  }
  return snapshots;
}

export async function commitActiveRowsToVaultForHost(
  host: MaintenanceVaultHost,
  activeRows: InspectedCacheEntry[],
  scopeNames: string[],
  skippedNames: string[],
  options: { keepLocalSnapshots: number; simpleMessage: boolean },
) {
  // 前置钩子：在移动任何 Subagent / 孤儿 .db 之前，先固化本地 Token 用量事件与费率锁
  const usageDbsToArchive = activeRows
    .flatMap(entry => entry.subTargets)
    .filter(sub => sub.isUsageDb)
    .map(sub => sub.path);
  if (usageDbsToArchive.length > 0) {
    if (!host.options.archiveDatabases) throw Error(bt('maintenance.err.missing_archive_service'));
    const archiveRes = await host.options.archiveDatabases(usageDbsToArchive);
    const archivedPaths = Array.isArray(archiveRes?.archivedPaths)
      ? archiveRes.archivedPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : null;
    const allArchived = Boolean(
      archivedPaths &&
      typeof archiveRes?.archivedCount === 'number' &&
      archiveRes.archivedCount >= usageDbsToArchive.length &&
      usageDbsToArchive.every(expected => archivedPaths.some(actual => pathsEqual(resolve(actual), resolve(expected))))
    );
    if (!allArchived) {
      throw Error(bt('usage.err.archive_not_persisted'));
    }
  }

  const usesMultiSchema = activeRows.some(row => !row.isSingleLegacyRoot);
  let stamp = Date.now();
  let snapshotFolderName = `GravityBox-缓存-${stamp}`;
  const primaryRoot = host.useSystemTrash ? host.fallbackTrashDir() : resolve(host.trash);
  let vaultRoot = primaryRoot;
  let primaryUsable = true;
  if (host.useSystemTrash) {
    await mkdir(vaultRoot, { recursive: true, mode: 0o700 });
  } else {
    try {
      await mkdir(primaryRoot, { recursive: true });
      await readdir(primaryRoot);
    } catch (error) {
      if (isTrashPermissionError(error)) {
        primaryUsable = false;
      } else {
        throw error;
      }
    }
  }
  const createUniqueSnapshotDir = async (rootDir: string): Promise<{ folderName: string; dirPath: string }> => {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const candidateName = `GravityBox-缓存-${stamp}`;
      const candidatePath = join(rootDir, candidateName);
      try {
        await mkdir(candidatePath, { mode: 0o700 });
        return { folderName: candidateName, dirPath: candidatePath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          stamp += 1;
          continue;
        }
        throw error;
      }
    }
    throw new Error('Failed to allocate unique maintenance snapshot directory');
  };
  let target = '';
  if (primaryUsable) {
    try {
      const created = await createUniqueSnapshotDir(vaultRoot);
      snapshotFolderName = created.folderName;
      target = created.dirPath;
    } catch (error) {
      if (!host.useSystemTrash && isTrashPermissionError(error)) {
        primaryUsable = false;
      } else {
        throw error;
      }
    }
  }
  if (!primaryUsable) {
    vaultRoot = host.fallbackTrashDir();
    await mkdir(vaultRoot, { recursive: true, mode: 0o700 });
    const created = await createUniqueSnapshotDir(vaultRoot);
    snapshotFolderName = created.folderName;
    target = created.dirPath;
  }

  const moved: Array<{
    entryName: string;
    from: string;
    to: string;
    kind?: 'file' | 'directory';
    isSqliteTarget?: boolean;
    sidecars?: ManifestSidecarRef[];
  }> = [];
  const operations: JournalMove[] = [];
  let sequence = 0;
  const needPostArchiveRecheck = usageDbsToArchive.length > 0;
  for (const row of activeRows) {
    if (needPostArchiveRecheck) {
      const recheck = row.isSingleLegacyRoot
        ? await host.inspectSingleProfileItem(row.name)
        : await host.inspectMultiTargetItem(row.name, row.subTargets);
      if (recheck.fingerprint !== row.fingerprint) throw Error(bt('maintenance.err.cache_changing_stop'));
    }
    for (const sub of row.subTargets) {
      const ownerRoot = host.resolveAllowedOwnerRoot(sub.path);
      if (!ownerRoot) throw Error(bt('maintenance.err.clear_out_of_bounds'));
      const agentDir = host.officialAgentDir?.() ?? (host.options.geminiDir ? join(host.options.geminiDir, 'antigravity') : undefined);
      if (
        hasForbiddenRelativeSegment(ownerRoot, sub.path) ||
        !isAllowedMaintenanceEntryPath(row.name, ownerRoot, sub.path, {
          profile: host.profile,
          agentDir,
        })
      ) {
        throw Error(bt('maintenance.err.protected_path_hit'));
      }
      const to = row.isSingleLegacyRoot
        ? join(target, row.name)
        : join(target, 'items', row.name, `${++sequence}-${basename(sub.path)}`);
      const subStat = await lstat(sub.path).catch(() => null);
      const entryKind: 'file' | 'directory' | undefined = subStat?.isDirectory()
        ? 'directory'
        : (subStat?.isFile() ? 'file' : undefined);
      const isSqliteSidecarCandidate = entryKind
        ? isSqliteSidecarTarget(entryKind, {
            isUsageDb: sub.isUsageDb,
            isSingleLegacyRoot: row.isSingleLegacyRoot,
            filePath: sub.path,
          })
        : false;
      const movedEntry: {
        entryName: string;
        from: string;
        to: string;
        kind?: 'file' | 'directory';
        isSqliteTarget?: boolean;
        sidecars?: ManifestSidecarRef[];
      } = {
        entryName: row.name,
        from: sub.path,
        to,
        ...(entryKind ? { kind: entryKind } : {}),
        isSqliteTarget: isSqliteSidecarCandidate,
      };
      moved.push(movedEntry);
      operations.push({ from: sub.path, to });
      if (isSqliteSidecarCandidate) {
        const subDir = dirname(sub.path);
        const recordedSidecars: ManifestSidecarRef[] = [];
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          const sidecarPath = sub.path + suffix;
          const sidecarRoot = host.resolveAllowedOwnerRoot(sidecarPath);
          if (!sidecarRoot || !pathsEqual(sidecarRoot, ownerRoot) || !pathsEqual(dirname(sidecarPath), subDir)) {
            throw Error(bt('maintenance.err.clear_out_of_bounds'));
          }
          if (hasForbiddenRelativeSegment(sidecarRoot, sidecarPath)) {
            throw Error(bt('maintenance.err.protected_path_hit'));
          }
          const stat = await lstat(sidecarPath).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
          if (stat) {
            if (stat.isSymbolicLink() || !stat.isFile()) throw Error(bt('maintenance.err.wal_identity'));
            const sidecarTo = to + suffix;
            recordedSidecars.push({ suffix, from: sidecarPath, to: sidecarTo });
            operations.push({ from: sidecarPath, to: sidecarTo });
          }
        }
        if (recordedSidecars.length > 0) {
          movedEntry.sidecars = recordedSidecars;
        }
      }
    }
  }

  const clearedBytes = activeRows.reduce((sum, row) => sum + row.bytes, 0);
  const clearedFiles = activeRows.reduce((sum, row) => sum + row.fileCount, 0);
  const movedLogicalNames = new Set(moved.map(row => row.entryName));
  const manifest: MaintenanceManifest = {
    schema: usesMultiSchema ? 2 : 1,
    at: new Date().toISOString(),
    moved,
    totalBytes: clearedBytes,
    fileCount: clearedFiles,
    scope: scopeNames,
  };
  await executeMoves(join(target, '恢复清单.json'), manifest, operations, move => host.guardJournalMove(target, move));
  host.clearCachedProtectedSummary();

  if (host.options.onMutated) {
    await host.options.onMutated();
  }

  let movedToSystemTrash = false;
  let usingFallbackTrash = vaultRoot !== primaryRoot;
  let finalTrashDir = vaultRoot;
  let finalRestorePath = target;
  let restorableInApp = true;

  if (host.useSystemTrash) {
    const trashMover = host.options.moveToSystemTrash ?? moveToSystemTrash;
    try {
      const trashResult = await trashMover([target]) as { moved?: unknown } | undefined;
      if (trashResult && typeof trashResult === 'object' && Array.isArray(trashResult.moved) && trashResult.moved.length === 0) {
        throw new Error('Recycle Bin moved 0 items');
      }
      movedToSystemTrash = true;
      usingFallbackTrash = false;
      finalTrashDir = 'Recycle Bin';
      finalRestorePath = '';
      restorableInApp = false;
    } catch {
      // 系统回收站不可用时，保留已落盘的 fallbackTrashDir 快照与恢复清单，支持应用内可撤回恢复
      movedToSystemTrash = false;
      usingFallbackTrash = true;
      finalTrashDir = vaultRoot;
      finalRestorePath = target;
      restorableInApp = true;
    }
  }

  const supersededSnapshotPaths = usingFallbackTrash
    ? await collectSupersededFallbackSnapshots(host.fallbackTrashDir(), snapshotFolderName, options.keepLocalSnapshots)
    : [];

  const movedItemCount = movedLogicalNames.size;
  const hasSkippedBrowser = skippedNames.includes('AgentBrowserCache');
  const skipSuffix = hasSkippedBrowser ? bt('maintenance.clear.skip_browser_suffix') : '';
  const message = options.simpleMessage
    ? bt('maintenance.simple.cleared_msg', { size: formatClearedBytesLabel(clearedBytes), skipSuffix })
    : bt('maintenance.clear.success', { count: movedItemCount, skipSuffix });

  return {
    ok: true,
    message,
    moved: movedItemCount,
    movedPaths: moved.length,
    skipped: skippedNames,
    clearedBytes,
    clearedFiles,
    snapshotId: snapshotFolderName,
    restorePath: finalRestorePath,
    trashDir: finalTrashDir,
    usingFallbackTrash,
    movedToSystemTrash,
    restorableInApp,
    supersededSnapshotPaths,
  };
}

export async function restoreSnapshotFromVaultForHost(
  host: MaintenanceVaultHost,
  snapshotId: unknown,
) {
  if (typeof snapshotId !== 'string' || !/^GravityBox-缓存-\d+$/.test(snapshotId)) {
    throw Error(bt('maintenance.err.invalid_snapshot_id'));
  }
  await host.guardHostStoppedForMutation('maintenance.err.quit_before_restore');
  let dir = '';
  for (const vaultRoot of host.candidateTrashDirs()) {
    const candidate = join(vaultRoot, snapshotId);
    const st = await lstat(candidate).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || isTrashPermissionError(error)) return null;
      throw error;
    });
    if (st && !st.isSymbolicLink() && st.isDirectory()) {
      dir = candidate;
      break;
    }
  }
  if (!dir) {
    throw Error(bt('maintenance.err.snapshot_not_found'));
  }
  const manifestPath = join(dir, '恢复清单.json');
  let manifest: MaintenanceManifest;
  try {
    manifest = await readMaintenanceManifest(manifestPath);
  } catch {
    throw Error(bt('maintenance.err.manifest_corrupt'));
  }
  if (manifest.transaction && ['prepared', 'recovery-required'].includes(manifest.transaction.phase)) {
    await reconcileMoves(manifestPath, manifest, move => host.guardJournalMove(dir, move));
    host.clearCachedProtectedSummary();
    await host.options.onMutated?.();
    return { ok: true, restored: 0, items: [], displacedCount: 0, message: bt('maintenance.restore.reconciled') };
  }
  if (manifest.transaction?.phase === 'rolled-back' && manifest.transaction.purpose !== 'restore') throw Error(bt('maintenance.err.already_rolled_back'));
  if (manifest.interrupted) throw Error(bt('maintenance.err.interrupted_snapshot'));
  if (manifest.restoredAt) throw Error(bt('maintenance.err.already_restored'));
  const moved: ManifestMovedRecord[] = Array.isArray(manifest.moved) ? (manifest.moved as ManifestMovedRecord[]) : [];
  if (moved.length === 0) throw Error(bt('maintenance.err.snapshot_empty'));

  const isSchemaV2 = manifest.schema === 2;
  const allowedLegacySet = new Set<string>([
    ...ALL_ALLOWED_CACHE_NAMES,
    ...STATEFUL_CACHE_NAMES,
  ]);

  interface ValidatedMovePlan {
    label: string;
    entryName: string;
    expectedFrom: string;
    expectedTo: string;
    ownerRoot: string;
    requiredSidecars: ManifestSidecarRef[];
    explicitSqliteFlag?: boolean;
    isSqliteTarget: boolean;
  }
  const plans: ValidatedMovePlan[] = [];
  const seenFromPaths = new Set<string>();
  const seenToPaths = new Set<string>();

  // === 阶段 1：全量预检 ===
  for (const item of moved) {
    const toPath = typeof item?.to === 'string' ? item.to : '';
    const fromPath = typeof item?.from === 'string' ? item.from : '';
    const explicitSqliteFlag = typeof item?.isSqliteTarget === 'boolean' ? item.isSqliteTarget : undefined;

    if (!isSchemaV2) {
      const name = basename(toPath);
      if (!name || !allowedLegacySet.has(name)) throw Error(bt('maintenance.err.unauthorized_dir'));
      if (seenToPaths.has(name)) throw Error(bt('maintenance.err.duplicate_item', { name }));
      seenToPaths.add(name);
      const expectedTo = join(dir, name);
      const expectedFrom = join(host.profile, name);
      if (!pathsEqual(toPath, expectedTo)) throw Error(bt('maintenance.err.snapshot_path_invalid'));
      if (fromPath && !pathsEqual(fromPath, expectedFrom)) throw Error(bt('maintenance.err.snapshot_path_invalid'));
      const requiredSidecars = extractExpectedSidecars(manifest, item, { strict: true, expectedFrom });
      plans.push({
        label: name,
        entryName: name,
        expectedFrom,
        expectedTo,
        ownerRoot: resolve(host.profile),
        requiredSidecars,
        explicitSqliteFlag,
        isSqliteTarget: false,
      });
    } else {
      const entryName = typeof item?.entryName === 'string' ? item.entryName : basename(toPath);
      if (!entryName || !allowedLegacySet.has(entryName)) {
        throw Error(bt('maintenance.err.unauthorized_dir'));
      }
      if (!toPath || !fromPath || !isStrictSubpath(dir, toPath)) {
        throw Error(bt('maintenance.err.snapshot_path_invalid'));
      }
      const ownerRoot = host.resolveAllowedOwnerRoot(fromPath);
      if (!ownerRoot) {
        throw Error(bt('maintenance.err.snapshot_out_of_bounds'));
      }
      const normFrom = resolve(fromPath);
      const agentDir = host.officialAgentDir?.() ?? (host.options.geminiDir ? join(host.options.geminiDir, 'antigravity') : undefined);
      if (
        hasForbiddenRelativeSegment(ownerRoot, normFrom) ||
        !isAllowedMaintenanceEntryPath(entryName, ownerRoot, normFrom, {
          profile: host.profile,
          agentDir,
        })
      ) {
        throw Error(bt('maintenance.err.protected_path_hit'));
      }
      const normTo = resolve(toPath);
      if (seenFromPaths.has(normFrom) || seenToPaths.has(normTo)) {
        throw Error(bt('maintenance.err.duplicate_item', { name: entryName }));
      }
      seenFromPaths.add(normFrom);
      seenToPaths.add(normTo);
      const requiredSidecars = extractExpectedSidecars(manifest, item, { strict: true, expectedFrom: normFrom });
      plans.push({
        label: basename(normFrom),
        entryName,
        expectedFrom: normFrom,
        expectedTo: normTo,
        ownerRoot,
        requiredSidecars,
        explicitSqliteFlag,
        isSqliteTarget: false,
      });
    }
  }

  for (const plan of plans) {
    for (const sc of plan.requiredSidecars) {
      if (
        !pathsEqual(sc.from, `${plan.expectedFrom}${sc.suffix}`) ||
        !pathsEqual(dirname(sc.from), dirname(plan.expectedFrom)) ||
        !pathsEqual(sc.to, `${plan.expectedTo}${sc.suffix}`) ||
        !pathsEqual(dirname(sc.to), dirname(plan.expectedTo))
      ) {
        throw Error(`SNAPSHOT_SIDECAR_PATH_MISMATCH: invalid sidecar target for ${plan.label}`);
      }
    }
    const toStat = await lstat(plan.expectedTo).catch(() => null);
    if (!toStat || toStat.isSymbolicLink() || (!toStat.isFile() && !toStat.isDirectory())) {
      throw Error(bt('maintenance.err.snapshot_entry_missing', { label: plan.label }));
    }
    const planKind: 'file' | 'directory' = toStat.isDirectory() ? 'directory' : 'file';
    if (planKind === 'directory' && plan.requiredSidecars.length > 0) {
      throw Error(`SNAPSHOT_SIDECAR_PATH_MISMATCH: directory target ${plan.label} cannot declare SQLite sidecars`);
    }
    plan.isSqliteTarget = isSqliteSidecarTarget(planKind, {
      explicitFlag: plan.explicitSqliteFlag,
      isSingleLegacyRoot: !isSchemaV2,
      filePath: plan.expectedFrom,
      hasRecordedSidecars: plan.requiredSidecars.length > 0,
    });
    await assertSafeDirectoryChain(plan.ownerRoot, plan.expectedFrom, {
      allowMissing: true,
      boundaryError: bt('maintenance.err.tx_out_of_bounds'),
      rootError: bt('maintenance.err.tx_root_mismatch'),
      segmentError: bt('maintenance.err.tx_parent_mismatch'),
    });
    if (plan.isSqliteTarget) {
      const requiredSuffixSet = new Set(plan.requiredSidecars.map(s => s.suffix));
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sideTo = `${plan.expectedTo}${suffix}`;
        const sideStat = await lstat(sideTo).catch(() => null);
        if (sideStat && sideStat.isSymbolicLink()) {
          throw Error(bt('maintenance.err.snapshot_log_symlink', { label: plan.label, suffix }));
        }
        if (requiredSuffixSet.has(suffix) && (!sideStat || !sideStat.isFile())) {
          throw Error(bt('maintenance.err.snapshot_entry_missing', { label: `${plan.label}${suffix}` }));
        }
        const sideExisting = await lstat(`${plan.expectedFrom}${suffix}`).catch(() => null);
        if (sideExisting && sideExisting.isSymbolicLink()) {
          throw Error(bt('maintenance.err.target_symlink', { path: `${plan.label}${suffix}` }));
        }
      }
    }
    const existingFrom = await lstat(plan.expectedFrom).catch(() => null);
    if (existingFrom && existingFrom.isSymbolicLink()) {
      throw Error(bt('maintenance.err.target_symlink', { path: plan.label }));
    }
  }

  // === 阶段 1.5：基于原始清理证据的全量快照完整性预检 ===
  const integrityReport = await verifySnapshotIntegrity(
    manifest,
    plans.map(plan => ({
      from: plan.expectedFrom,
      to: plan.expectedTo,
      requiredSidecars: plan.requiredSidecars,
    })),
  );
  if (integrityReport.status === 'corrupted') {
    throw Error(`SNAPSHOT_CORRUPTED: ${integrityReport.reason ?? 'snapshot integrity check failed'}`);
  }
  if (integrityReport.status === 'unverified') {
    throw Error(`SNAPSHOT_UNVERIFIED: ${integrityReport.reason ?? 'snapshot could not be fully verified'}`);
  }

  const displacedDir = join(dir, 'displaced');
  const displacedItems: Array<{ original: string; displaced: string; isSidecar?: boolean }> = [];
  const operations: JournalMove[] = [];
  let sequence = 0;
  for (const plan of plans) {
    // 非数据库目标（普通目录/普通文件）只处理自身，绝不触碰相邻同名 -journal/-wal/-shm 文件；
    // 数据库目标则同时移走目标处现存的旧侧文件，防止旧 WAL 污染还原后的数据库。
    const targetSuffixes = plan.isSqliteTarget ? ['', ...SQLITE_SIDECAR_SUFFIXES] : [''];
    for (const suffix of targetSuffixes) {
      const original = plan.expectedFrom + suffix;
      const existing = await lstat(original).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
      if (existing) {
        const displaced = join(displacedDir, `${plan.label}${suffix}.displaced-${Date.now()}-${++sequence}-${randomUUID()}`);
        displacedItems.push({ original, displaced, ...(suffix ? { isSidecar: true } : {}) });
        operations.push({ from: original, to: displaced });
      }
    }
  }
  for (const plan of plans) {
    // 源侧严格只还原主项及已通过 03 完整性校验清单记录的侧文件
    operations.push({ from: plan.expectedTo, to: plan.expectedFrom });
    if (plan.isSqliteTarget) {
      for (const sc of plan.requiredSidecars) {
        operations.push({ from: sc.to, to: sc.from });
      }
    }
  }

  // 执行前二次复核全部快照源（防预检与执行之间的替换竞争）
  await host.options.beforeRestoreExecute?.();
  for (const [verifiedPath, expectedRecord] of integrityReport.verifiedPaths.entries()) {
    await reverifySnapshotSourceBeforeMove(verifiedPath, expectedRecord);
  }

  const uniqueDisplacedCount = displacedItems.filter(item => !item.isSidecar).length;
  const displacedSidecarCount = displacedItems.filter(item => Boolean(item.isSidecar)).length;
  await executeMoves(
    manifestPath,
    manifest,
    operations,
    async move => {
      await host.guardJournalMove(dir, move);
      const expectedRecord = integrityReport.verifiedPaths.get(move.from);
      if (expectedRecord) {
        await reverifySnapshotSourceBeforeMove(move.from, expectedRecord);
      }
    },
    {
      restoredAt: new Date().toISOString(),
      displacedCount: uniqueDisplacedCount,
      displacedFilesCount: displacedItems.length,
      displacedSidecarCount,
      displaced: displacedItems.map(item => ({ from: item.original, to: item.displaced, isSidecar: Boolean(item.isSidecar) })),
    },
  );
  host.clearCachedProtectedSummary();
  const restoredLogicalNames = new Set(plans.map(plan => plan.entryName));

  if (host.options.onMutated) {
    await host.options.onMutated();
  }

  const restoredNames = Array.from(restoredLogicalNames);
  const restoredTitles = restoredNames.map(n => getCacheMetadata(n)?.title ?? n);
  const titles = restoredTitles.join(bt('common.list_separator'));
  return {
    ok: true,
    restored: restoredNames.length,
    items: restoredNames,
    displacedCount: uniqueDisplacedCount,
    displacedFilesCount: displacedItems.length,
    displacedSidecarCount,
    displacedDetails: displacedItems.map(item => ({
      from: item.original,
      to: item.displaced,
      isSidecar: Boolean(item.isSidecar),
    })),
    message: uniqueDisplacedCount > 0
      ? bt('maintenance.restore.success_displaced', { titles, count: uniqueDisplacedCount })
      : bt('maintenance.restore.success', { titles }),
  };
}
