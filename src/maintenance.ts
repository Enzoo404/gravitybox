import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ReentrantMutex } from './mutex.js';
import { reconcileMoves, readMaintenanceManifest, type JournalMove } from './maintenance-journal.js';
import {
  ALL_ALLOWED_CACHE_NAMES,
  CACHE_NAMES,
  EXTENDED_CACHE_NAMES,
  HISTORY_SLIMMING_NAMES,
  STATEFUL_CACHE_NAMES,
  antigravityRunning,
  isStrictSubpath,
  namesForMaintenanceScopes,
  normalizeMaintenanceScopes,
  normalizeRetentionDays,
  type CacheMaintenanceOptions,
  type InspectedCacheEntry,
  type MaintenanceScope,
  type ProcessProbeState,
  type SubTargetSpec,
} from './maintenance-catalog.js';
import { bt } from './i18n.js';
import {
  defaultGravityBoxCacheDir,
  defaultTrashDir,
  isWindows,
} from './platform/index.js';
import {
  checkRunningConversation,
  collectAgentConversationTargets,
  collectBrowserProfileCandidates,
  collectPartitionsCandidates,
  inspectMultiTargetItem,
  inspectNamedEntry,
  inspectReadOnlyPaths,
  inspectSingleProfileItem,
  loadConversationIndex,
  type AgentConversationTargetsResult,
  type MaintenanceDiscoveryContext,
} from './maintenance-discovery.js';
import {
  assertSafeDirectoryChain,
  ensureSafeAncestors,
  inspectProcessStateForHost,
  isTrashPermissionError,
  probeBrowserStateForHost,
  probeHostStateForHost,
} from './maintenance-safety.js';
import {
  commitActiveRowsToVaultForHost,
  listSnapshotHistory,
  restoreSnapshotFromVaultForHost,
  type MaintenanceVaultHost,
} from './maintenance-vault.js';

export * from './maintenance-catalog.js';

export class CacheMaintenance {
  private mutex = new ReentrantMutex();
  private lastRetentionDays = 7;
  private prepared?: {
    token: string;
    at: number;
    retentionDays: number;
    entries: Array<{
      name: string;
      fingerprint: string;
      defaultSelected: boolean;
    }>;
  };

  private useDefaultRunningProbe = false;
  private readonly trash: string;
  private readonly useSystemTrash: boolean;

  constructor(
    private profile: string,
    trash?: string,
    private running: () => Promise<boolean | ProcessProbeState> = antigravityRunning,
    private options: CacheMaintenanceOptions = {},
  ) {
    this.useSystemTrash = trash === undefined && isWindows();
    this.trash = trash ?? defaultTrashDir();
    this.useDefaultRunningProbe = running === antigravityRunning;
  }

  setTarget(profile: string, options: CacheMaintenanceOptions = {}) {
    this.profile = profile;
    this.options = {
      archiveDatabases: this.options.archiveDatabases,
      onMutated: this.options.onMutated,
      browserRunning: this.options.browserRunning,
      processProbe: this.options.processProbe,
      ...options,
    };
    this.prepared = undefined;
    this.cachedProtectedSummary = undefined;
    this.useDefaultRunningProbe = true;
    this.running = antigravityRunning;
  }

  setHooks(hooks: Pick<CacheMaintenanceOptions, 'archiveDatabases' | 'onMutated' | 'browserRunning' | 'processProbe'>) {
    this.options = { ...this.options, ...hooks };
  }

  private fallbackTrashDir(): string {
    if (this.options.fallbackTrashDir) {
      return resolve(this.options.fallbackTrashDir);
    }
    if (this.options.stateDir) {
      return join(resolve(this.options.stateDir), 'maintenance-trash');
    }
    return join(defaultGravityBoxCacheDir(), 'maintenance-trash');
  }

  private candidateTrashDirs(): string[] {
    if (this.useSystemTrash) {
      return [this.fallbackTrashDir()];
    }
    return Array.from(new Set([resolve(this.trash), this.fallbackTrashDir()]));
  }

  private async isPrimaryTrashAccessible(): Promise<boolean> {
    if (this.useSystemTrash) return true;
    try {
      await readdir(resolve(this.trash));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      if (isTrashPermissionError(error)) return false;
      return false;
    }
  }

  private officialAgentDir(): string | undefined {
    if (!this.options.geminiDir) return undefined;
    return join(this.options.geminiDir, 'antigravity');
  }

  private allowedRootDirs(): string[] {
    const roots = [resolve(this.profile)];
    const agentDir = this.officialAgentDir();
    if (agentDir) roots.push(resolve(agentDir));
    return roots;
  }

  private resolveAllowedOwnerRoot(candidatePath: string): string | undefined {
    return this.allowedRootDirs().find(root => isStrictSubpath(root, candidatePath));
  }

  private probeHost() {
    return {
      useDefaultRunningProbe: this.useDefaultRunningProbe,
      running: this.running,
      options: this.options,
      officialAgentDir: () => this.officialAgentDir(),
    };
  }

  private probeHostState(): Promise<ProcessProbeState> {
    return probeHostStateForHost(this.probeHost());
  }

  private probeBrowserState(): Promise<ProcessProbeState> {
    return probeBrowserStateForHost(this.probeHost());
  }

  private async guardHostStoppedForMutation(runningErrorKey: 'maintenance.err.quit_before_clear' | 'maintenance.err.quit_before_restore' | 'maintenance.err.quit_before_recovery'): Promise<void> {
    const state = await this.probeHostState();
    if (state === 'running') throw Error(bt(runningErrorKey));
    if (state === 'unknown') throw Error(bt('maintenance.err.process_probe_unknown'));
  }

  private async guardJournalMove(snapshot: string, move: JournalMove): Promise<void> {
    await this.guardHostStoppedForMutation('maintenance.err.quit_before_recovery');
    for (const path of [move.from, move.to]) {
      const root = isStrictSubpath(snapshot, path) ? snapshot : this.allowedRootDirs().find(root => isStrictSubpath(root, path));
      if (!root) throw Error(bt('maintenance.err.tx_out_of_bounds'));
      // Reject symlink ancestors even when the last few destination directories do not exist yet.
      await assertSafeDirectoryChain(root, path, {
        allowMissing: true,
        boundaryError: bt('maintenance.err.tx_out_of_bounds'),
        rootError: bt('maintenance.err.tx_root_mismatch'),
        segmentError: bt('maintenance.err.tx_parent_mismatch'),
      });
    }
    if (move.from.includes('browser_profile') || move.to.includes('browser_profile')) {
      const browserState = await this.probeBrowserState();
      if (browserState === 'running') throw Error(bt('maintenance.err.browser_busy_pause'));
      if (browserState === 'unknown') throw Error(bt('maintenance.err.process_probe_unknown'));
    }
  }

  private async recoverPendingSnapshots(): Promise<boolean> {
    return await this.mutex.run(async () => {
      if (await this.probeHostState() !== 'stopped') return false;
      let recoveredAny = false;
      for (const vaultRoot of this.candidateTrashDirs()) {
        let names: string[];
        try {
          names = await readdir(vaultRoot);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' || isTrashPermissionError(error)) continue;
          throw error;
        }
        for (const id of names.filter(name => /^GravityBox-缓存-\d+$/.test(name))) {
          const dir = join(vaultRoot, id), file = join(dir, '恢复清单.json');
          const stat = await lstat(dir).catch(() => null);
          if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
          try {
            const manifest = await readMaintenanceManifest(file);
            const changed = await reconcileMoves(file, manifest, move => this.guardJournalMove(dir, move));
            if (changed) recoveredAny = true;
          } catch { /* Keep the prepared plan visible; explicit restore can retry after conflicts are resolved. */ }
        }
      }
      if (recoveredAny) {
        this.cachedProtectedSummary = undefined;
        this.prepared = undefined;
        await this.options.onMutated?.();
      }
      return recoveredAny;
    }, { label: bt('maintenance.lock.clear') });
  }

  private discoveryContext(): MaintenanceDiscoveryContext {
    return {
      profile: this.profile,
      options: this.options,
      officialAgentDir: () => this.officialAgentDir(),
      allowedRootDirs: () => this.allowedRootDirs(),
      ensureSafeAncestors: (rootDir, targetPath) => ensureSafeAncestors(rootDir, targetPath),
    };
  }

  private vaultHost(): MaintenanceVaultHost {
    return {
      profile: this.profile,
      trash: this.trash,
      useSystemTrash: this.useSystemTrash,
      options: this.options,
      officialAgentDir: () => this.officialAgentDir(),
      fallbackTrashDir: () => this.fallbackTrashDir(),
      candidateTrashDirs: () => this.candidateTrashDirs(),
      resolveAllowedOwnerRoot: candidatePath => this.resolveAllowedOwnerRoot(candidatePath),
      guardHostStoppedForMutation: key => this.guardHostStoppedForMutation(key),
      guardJournalMove: (snapshot, move) => this.guardJournalMove(snapshot, move),
      inspectSingleProfileItem: name => this.inspectSingleProfileItem(name),
      inspectMultiTargetItem: (name, candidates, opts) => this.inspectMultiTargetItem(name, candidates, opts),
      clearCachedProtectedSummary: () => { this.cachedProtectedSummary = undefined; },
    };
  }

  private inspectSingleProfileItem(name: string): Promise<InspectedCacheEntry> {
    return inspectSingleProfileItem(this.discoveryContext(), name);
  }

  private inspectMultiTargetItem(
    name: string,
    candidates: SubTargetSpec[],
    options?: { dynamicSubtitle?: string; itemCount?: number }
  ): Promise<InspectedCacheEntry> {
    return inspectMultiTargetItem(this.discoveryContext(), name, candidates, options);
  }

  private collectPartitionsCandidates(): Promise<SubTargetSpec[]> {
    return collectPartitionsCandidates(this.discoveryContext());
  }

  private collectBrowserProfileCandidates(): Promise<SubTargetSpec[]> {
    return collectBrowserProfileCandidates(this.discoveryContext());
  }

  async loadConversationIndex(agentDir: string) {
    return loadConversationIndex(agentDir);
  }

  async hasRunningConversation(): Promise<boolean> {
    return checkRunningConversation(this.officialAgentDir());
  }

  private collectAgentConversationTargets(retentionDays: number): Promise<AgentConversationTargetsResult> {
    return collectAgentConversationTargets(this.discoveryContext(), retentionDays);
  }

  private inspectNamedEntry(
    name: string,
    retentionDays: number,
    cachedAgentTargets?: AgentConversationTargetsResult
  ): Promise<InspectedCacheEntry> {
    return inspectNamedEntry(this.discoveryContext(), name, retentionDays, cachedAgentTargets);
  }

  private cachedProtectedSummary?: {
    at: number;
    retentionDays: number;
    rawGroups: Array<{
      id: string;
      title: string;
      subtitle: string;
      icon: string;
      bytes: number;
      fileCount: number;
      exists: boolean;
      truncated?: boolean;
    }>;
  };

  private async scanProtectedSummary(
    retentionDays = this.lastRetentionDays,
    precomputed?: {
      browserSpecs: SubTargetSpec[];
      agentTargets: AgentConversationTargetsResult;
    }
  ) {
    let rawGroups = this.cachedProtectedSummary
      && this.cachedProtectedSummary.retentionDays === retentionDays
      && Date.now() - this.cachedProtectedSummary.at < 60_000
      ? this.cachedProtectedSummary.rawGroups
      : undefined;

    if (!rawGroups) {
      const groups: Array<{ id: string; title: string; subtitle: string; icon: string; paths: string[]; excludePaths?: ReadonlySet<string> }> = [
        {
          id: 'workspace',
          title: bt('maintenance.protected.workspace.title'),
          subtitle: bt('maintenance.protected.workspace.sub'),
          icon: 'folder.badge.gearshape',
          paths: [
            join(this.profile, 'User'),
            ...STATEFUL_CACHE_NAMES.map(name => join(this.profile, name)),
          ],
        },
      ];
      const agentDir = this.officialAgentDir();
      if (agentDir) {
        const [agentDirStat, browserCacheSpecs, agentTargets] = await Promise.all([
          lstat(agentDir).catch(() => null),
          precomputed ? Promise.resolve(precomputed.browserSpecs) : this.collectBrowserProfileCandidates(),
          precomputed ? Promise.resolve(precomputed.agentTargets) : this.collectAgentConversationTargets(retentionDays),
        ]);
        const agentDirExists = Boolean(agentDirStat);
        const convExcludeSet = new Set<string>();
        for (const spec of browserCacheSpecs) convExcludeSet.add(spec.path);
        for (const spec of agentTargets.orphanTargets) convExcludeSet.add(spec.path);
        for (const spec of agentTargets.taskStepTargets) convExcludeSet.add(spec.path);
        for (const spec of agentTargets.verboseTranscriptTargets) convExcludeSet.add(spec.path);
        for (const spec of agentTargets.subagentDbTargets) {
          convExcludeSet.add(spec.path);
          for (const suffix of ['-journal', '-wal', '-shm']) {
            convExcludeSet.add(`${spec.path}${suffix}`);
          }
        }
        groups.push({
          id: 'conversations',
          title: bt('maintenance.protected.conversations.title'),
          subtitle: bt('maintenance.protected.conversations.sub'),
          icon: 'bubble.left.and.bubble.right',
          paths: agentDirExists ? [agentDir] : [this.options.geminiDir!],
          excludePaths: convExcludeSet,
        });
      }
      if (this.options.stateDir) {
        groups.push({
          id: 'gravitybox',
          title: bt('maintenance.protected.gravitybox.title'),
          subtitle: bt('maintenance.protected.gravitybox.sub'),
          icon: 'person.text.rectangle',
          paths: [this.options.stateDir],
          excludePaths: new Set([this.fallbackTrashDir()]),
        });
      }
      rawGroups = await Promise.all(groups.map(async group => {
        const stats = await inspectReadOnlyPaths(group.paths, 80000, 2800, group.excludePaths);
        return {
          id: group.id,
          title: group.title,
          subtitle: group.subtitle,
          icon: group.icon,
          bytes: stats.bytes,
          fileCount: stats.fileCount,
          exists: stats.exists,
          truncated: stats.truncated,
        };
      }));
      this.cachedProtectedSummary = { at: Date.now(), retentionDays, rawGroups };
    }

    const protectedEntries = rawGroups.map(g => {
      const title = bt(`maintenance.protected.${g.id}.title`, undefined, g.title);
      const subtitle = bt(`maintenance.protected.${g.id}.sub`, undefined, g.subtitle);
      return { ...g, title, subtitle, protected: true as const };
    });

    return {
      protectedEntries,
      protectedBytes: protectedEntries.reduce((n, e) => n + e.bytes, 0),
      truncated: protectedEntries.some(e => e.truncated),
    };
  }

  async history(options?: { skipRecovery?: boolean }) {
    if (!options?.skipRecovery) {
      await this.recoverPendingSnapshots();
    }
    return listSnapshotHistory(this.vaultHost());
  }

  async scan(scanOptions?: { retentionDays?: unknown }) {
    return this.mutex.run(async () => {
      // Run any pending crash recovery serially BEFORE collecting cache entries so the
      // scan result and token fingerprints strictly match the post-recovery filesystem state.
      await this.recoverPendingSnapshots();

      const retentionDays = scanOptions?.retentionDays !== undefined
        ? normalizeRetentionDays(scanOptions.retentionDays)
        : this.lastRetentionDays;
      this.lastRetentionDays = retentionDays;

      const [baseEntries, extEntries, partCandidates, browserCandidates, agentConvTargets] = await Promise.all([
        Promise.all(CACHE_NAMES.map(name => this.inspectSingleProfileItem(name))),
        Promise.all(EXTENDED_CACHE_NAMES.map(async extName => {
          try {
            await lstat(join(this.profile, extName));
            return await this.inspectSingleProfileItem(extName);
          } catch {
            return null;
          }
        })),
        this.collectPartitionsCandidates(),
        this.collectBrowserProfileCandidates(),
        this.collectAgentConversationTargets(retentionDays),
      ]);

      const windowDesc = retentionDays > 0 ? bt('maintenance.window.days_ago', { days: retentionDays }) : bt('maintenance.window.inactive');
      const [
        partEntry,
        browserEntry,
        orphanEntry,
        taskStepEntry,
        verboseTranscriptEntry,
        subagentDbEntry,
        procState,
        protectedSummary,
        snapshots,
        primaryAccessible,
      ] = await Promise.all([
        partCandidates.length > 0 ? this.inspectMultiTargetItem('PartitionsCache', partCandidates) : Promise.resolve(null),
        browserCandidates.length > 0 ? this.inspectMultiTargetItem('AgentBrowserCache', browserCandidates) : Promise.resolve(null),
        agentConvTargets.orphanTargets.length > 0
          ? this.inspectMultiTargetItem('OrphanAgentData', agentConvTargets.orphanTargets)
          : Promise.resolve(null),
        agentConvTargets.taskStepTargets.length > 0
          ? this.inspectMultiTargetItem('AgentTaskStepLogs', agentConvTargets.taskStepTargets, {
              dynamicSubtitle: bt('maintenance.dynamic.task_step_sub', { windowDesc }),
            })
          : Promise.resolve(null),
        agentConvTargets.verboseTranscriptTargets.length > 0
          ? this.inspectMultiTargetItem('AgentVerboseTranscripts', agentConvTargets.verboseTranscriptTargets, {
              dynamicSubtitle: bt('maintenance.dynamic.verbose_sub', { windowDesc }),
            })
          : Promise.resolve(null),
        agentConvTargets.subagentDbTargets.length > 0
          ? this.inspectMultiTargetItem('AgentSubagentDatabases', agentConvTargets.subagentDbTargets, {
              dynamicSubtitle: bt('maintenance.dynamic.subagent_sub', { windowDesc, count: agentConvTargets.subagentCount }),
              itemCount: agentConvTargets.subagentCount,
            })
          : Promise.resolve(null),
        inspectProcessStateForHost(this.probeHost()),
        this.scanProtectedSummary(retentionDays, {
          browserSpecs: browserCandidates,
          agentTargets: agentConvTargets,
        }),
        this.history({ skipRecovery: true }),
        this.isPrimaryTrashAccessible(),
      ]);

      const dynamicEntries = [
        partEntry,
        browserEntry,
        orphanEntry,
        taskStepEntry,
        verboseTranscriptEntry,
        subagentDbEntry,
      ].filter((e): e is InspectedCacheEntry => e !== null && (e.bytes > 0 || !e.clearable));

      const fullEntries: InspectedCacheEntry[] = [
        ...baseEntries,
        ...extEntries.filter((e): e is InspectedCacheEntry => e !== null),
        ...dynamicEntries,
      ];

      const token = randomUUID();
      this.prepared = {
        token,
        at: Date.now(),
        retentionDays,
        entries: fullEntries.map(e => ({
          name: e.name,
          fingerprint: e.fingerprint,
          defaultSelected: e.defaultSelected,
        })),
      };

      const { running, browserBusy, hostState, browserState, processProbeUnknown } = procState;
      const usingFallbackTrash = this.useSystemTrash ? false : !primaryAccessible;
      const trashDir = this.useSystemTrash
        ? 'Recycle Bin'
        : primaryAccessible
          ? resolve(this.trash)
          : this.fallbackTrashDir();

      const entries = fullEntries.map(({ isSingleLegacyRoot: _legacy, subTargets: _subs, ...publicEntry }) => publicEntry);
      const safeBytes = entries.filter(e => e.category === 'safe').reduce((n, e) => n + e.bytes, 0);
      const statefulBytes = entries.filter(e => e.category === 'stateful').reduce((n, e) => n + e.bytes, 0);

      const clearableSafeEntries = entries.filter(e => e.category === 'safe' && e.clearable !== false && e.bytes > 0);
      const clearableHistoryEntries = entries.filter(e => e.category === 'stateful' && e.clearable !== false && e.bytes > 0);
      const runtimeClearableBytes = clearableSafeEntries.reduce((n, e) => n + e.bytes, 0);
      const runtimeClearableFiles = clearableSafeEntries.reduce((n, e) => n + e.fileCount, 0);
      const historyClearableBytes = clearableHistoryEntries.reduce((n, e) => n + e.bytes, 0);
      const historyClearableFiles = clearableHistoryEntries.reduce((n, e) => n + e.fileCount, 0);

      const firstRestorable = snapshots.find(s => s.restorable === true);
      const latestRestorableSnapshot = firstRestorable
        ? {
            id: firstRestorable.id,
            at: firstRestorable.at,
            timestamp: firstRestorable.timestamp,
            totalBytes: firstRestorable.totalBytes,
            fileCount: firstRestorable.fileCount,
            snapshotPath: firstRestorable.snapshotPath,
          }
        : null;

      return {
        ok: true,
        token,
        retentionDays,
        entries,
        buckets: {
          runtimeCache: {
            id: 'runtime_cache' as const,
            bytes: runtimeClearableBytes,
            clearableBytes: runtimeClearableBytes,
            fileCount: runtimeClearableFiles,
            available: runtimeClearableBytes > 0,
          },
          historyLogs: {
            id: 'history_logs' as const,
            bytes: historyClearableBytes,
            clearableBytes: historyClearableBytes,
            fileCount: historyClearableFiles,
            subagentCount: agentConvTargets.subagentCount,
            retentionDays,
            available: historyClearableBytes > 0,
          },
        },
        safeBytes,
        statefulBytes,
        totalBytes: safeBytes + statefulBytes,
        totalFiles: entries.reduce((n, e) => n + e.fileCount, 0),
        uncertainConversations: { count: agentConvTargets.uncertainCount, message: bt('maintenance.scan.uncertain_msg') },
        protectedEntries: protectedSummary.protectedEntries,
        protectedBytes: protectedSummary.protectedBytes,
        truncated: protectedSummary.truncated === true,
        snapshots,
        latestRestorableSnapshot,
        trashDir,
        usingFallbackTrash,
        running,
        browserBusy,
        hostState,
        browserState,
        processProbeUnknown,
        ...(processProbeUnknown ? { probeWarning: bt('maintenance.err.process_probe_unknown') } : {}),
        scannedAt: Math.floor(Date.now() / 1000),
      };
    }, { label: bt('maintenance.lock.scan') });
  }

  async smartClear(smartOptions?: {
    scopes?: unknown;
    retentionDays?: unknown;
    keepLocalSnapshots?: unknown;
  }) {
    return this.mutex.run(async () => {
      this.prepared = undefined;
      await this.guardHostStoppedForMutation('maintenance.err.quit_before_clear');
      await this.recoverPendingSnapshots();
      const scopes: MaintenanceScope[] = normalizeMaintenanceScopes(smartOptions?.scopes);
      const retentionDays = smartOptions?.retentionDays !== undefined
        ? normalizeRetentionDays(smartOptions.retentionDays)
        : this.lastRetentionDays;
      this.lastRetentionDays = retentionDays;
      const keepLocalSnapshots = typeof smartOptions?.keepLocalSnapshots === 'number' && Number.isFinite(smartOptions.keepLocalSnapshots)
        ? Math.max(0, Math.min(8, Math.floor(smartOptions.keepLocalSnapshots)))
        : 1;

      let candidateNames = namesForMaintenanceScopes(scopes);
      const skippedNames: string[] = [];
      if (candidateNames.includes('AgentBrowserCache') && (await this.probeBrowserState()) !== 'stopped') {
        candidateNames = candidateNames.filter(n => n !== 'AgentBrowserCache');
        skippedNames.push('AgentBrowserCache');
      }

      const needsAgentTargets = candidateNames.some(n =>
        n === 'OrphanAgentData' || (HISTORY_SLIMMING_NAMES as readonly string[]).includes(n)
      );
      const sharedAgentTargets = needsAgentTargets
        ? await this.collectAgentConversationTargets(retentionDays)
        : undefined;

      const extSet = new Set<string>(EXTENDED_CACHE_NAMES);
      const inspectedList = await Promise.all(candidateNames.map(async name => {
        if (extSet.has(name)) {
          const exists = await lstat(join(this.profile, name)).then(() => true).catch(() => false);
          if (!exists) return null;
        }
        return await this.inspectNamedEntry(name, retentionDays, sharedAgentTargets);
      }));

      const activeRows: InspectedCacheEntry[] = [];
      for (const inspected of inspectedList) {
        if (!inspected) continue;
        if (!inspected.clearable) {
          skippedNames.push(inspected.name);
          continue;
        }
        if (inspected.exists && inspected.bytes > 0 && inspected.subTargets.length > 0) {
          activeRows.push(inspected);
        }
      }

      if (activeRows.length === 0) {
        this.cachedProtectedSummary = undefined;
        const primaryAccessible = await this.isPrimaryTrashAccessible();
        return {
          ok: true,
          scopes,
          message: bt('maintenance.simple.nothing_cleared'),
          moved: 0,
          movedPaths: 0,
          skipped: skippedNames,
          clearedBytes: 0,
          clearedFiles: 0,
          snapshotId: '',
          restorePath: '',
          trashDir: this.useSystemTrash ? 'Recycle Bin' : primaryAccessible ? resolve(this.trash) : this.fallbackTrashDir(),
          usingFallbackTrash: this.useSystemTrash ? false : !primaryAccessible,
          supersededSnapshotPaths: [] as string[],
        };
      }

      const committed = await commitActiveRowsToVaultForHost(
        this.vaultHost(),
        activeRows,
        activeRows.map(r => r.name),
        skippedNames,
        { keepLocalSnapshots, simpleMessage: true },
      );
      return {
        ...committed,
        scopes,
      };
    }, { label: bt('maintenance.lock.clear') });
  }

  async clear(token: unknown, selectedNames?: unknown, _options?: { keepLocalSnapshots?: number }) {
    return this.mutex.run(async () => {
      const saved = this.prepared;
      this.prepared = undefined;
      if (!saved || saved.token !== token || Date.now() - saved.at > 120000) {
        throw Error(bt('maintenance.err.manifest_expired'));
      }
      await this.guardHostStoppedForMutation('maintenance.err.quit_before_clear');
      if (await this.recoverPendingSnapshots()) {
        throw Error(bt('maintenance.err.cache_changed'));
      }
      const allowedSet = new Set<string>(ALL_ALLOWED_CACHE_NAMES);
      let targetNames: string[];
      if (selectedNames === undefined) {
        targetNames = saved.entries.filter(e => e.defaultSelected !== false).map(e => e.name);
      } else if (Array.isArray(selectedNames) && selectedNames.length > 0) {
        targetNames = selectedNames.map(String).filter(n => allowedSet.has(n));
        if (targetNames.length === 0 || targetNames.length !== selectedNames.length) {
          throw Error(bt('maintenance.err.invalid_selection'));
        }
      } else {
        throw Error(bt('maintenance.err.invalid_selection'));
      }

      // 独立沙箱浏览器进程（如 MCP Chromium）占用或无法确认浏览器进程状态时：局部跳过 AgentBrowserCache，不阻断其余项
      const skippedNames: string[] = [];
      if (targetNames.includes('AgentBrowserCache')) {
        const browserState = await this.probeBrowserState();
        if (browserState !== 'stopped') {
          targetNames = targetNames.filter(n => n !== 'AgentBrowserCache');
          skippedNames.push('AgentBrowserCache');
          if (targetNames.length === 0) {
            throw Error(bt(browserState === 'unknown' ? 'maintenance.err.process_probe_unknown' : 'maintenance.err.browser_busy_clear'));
          }
        }
      }

      const targetSet = new Set(targetNames);
      const current: InspectedCacheEntry[] = [];
      const needsAgentTargets = targetNames.some(n =>
        n === 'OrphanAgentData' || (HISTORY_SLIMMING_NAMES as readonly string[]).includes(n)
      );
      const sharedAgentTargets = needsAgentTargets
        ? await this.collectAgentConversationTargets(saved.retentionDays)
        : undefined;
      for (const savedEntry of saved.entries) {
        if (!targetSet.has(savedEntry.name)) continue;
        const inspected = await this.inspectNamedEntry(savedEntry.name, saved.retentionDays, sharedAgentTargets);
        if (!inspected.clearable || inspected.fingerprint !== savedEntry.fingerprint) {
          throw Error(bt('maintenance.err.cache_changed'));
        }
        current.push(inspected);
      }

      const activeRows = current.filter(row => row.exists && row.subTargets.length > 0);
      if (activeRows.length === 0) {
        this.cachedProtectedSummary = undefined;
        const primaryAccessible = await this.isPrimaryTrashAccessible();
        return {
          ok: true,
          message: bt('maintenance.clear.nothing_to_clear'),
          moved: 0,
          movedPaths: 0,
          skipped: skippedNames,
          clearedBytes: 0,
          clearedFiles: 0,
          snapshotId: '',
          restorePath: '',
          trashDir: this.useSystemTrash ? 'Recycle Bin' : primaryAccessible ? resolve(this.trash) : this.fallbackTrashDir(),
          usingFallbackTrash: this.useSystemTrash ? false : !primaryAccessible,
          supersededSnapshotPaths: [] as string[],
        };
      }

      return await commitActiveRowsToVaultForHost(this.vaultHost(), activeRows, targetNames, skippedNames, {
        keepLocalSnapshots: _options?.keepLocalSnapshots ?? 1,
        simpleMessage: false,
      });
    }, { label: bt('maintenance.lock.clear') });
  }

  async restore(snapshotId: unknown) {
    return this.mutex.run(
      () => restoreSnapshotFromVaultForHost(this.vaultHost(), snapshotId),
      { label: bt('maintenance.lock.restore') }
    );
  }
}
