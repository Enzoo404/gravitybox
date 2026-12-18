import { existsSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import type { Server } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AccountsManager } from './accounts.js';
import { detectInstalledChannels } from './application-target.js';
import { loadBootstrapCliConfig, migrateLegacyInsidersConfig } from './bootstrap/cli-config.js';
import { createIpcServer, prepareIpcTransport, type PreparedIpcTransport } from './bootstrap/ipc-server.js';
import { createLocalizationRuntime, type LocalizationRuntime } from './bootstrap/localization-runtime.js';
import {
  createControllerAndRemoteRuntime,
  createCoreDataServices,
  type ControllerAndRemoteRuntime,
  type CoreDataServices,
} from './bootstrap/runtime-services.js';
import {
  createStartQuotaRefreshTask,
  startBackgroundSchedulers,
  type BackgroundSchedulersHandle,
} from './bootstrap/schedulers.js';
import type { Controller } from './controller.js';
import { warnThrottled } from './diag-log.js';
import { sanitizeError } from './files.js';
import { runStateDirRetentionMaintenance } from './state-dir-retention.js';
import { bt } from './i18n.js';
import { request, sendIpcRequestToEndpoint } from './ipc/client.js';
import type { IpcHandlerContext } from './ipc/context.js';
import {
  buildDashboardAggregate,
  refreshStandbyAccountViaRemoteSsh,
  resolveUnsavedLiveSubscriptionTier,
  type DashboardAggregate,
  type DashboardAggregateDeps,
} from './ipc/dashboard-aggregate.js';
import { detectActivePbConversationWrite } from './ipc/pb-activity.js';
import { canonicalPayload } from './ipc-idempotency.js';
import {
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
  projectQuotaContract,
} from './ipc-projections.js';
import { cleanupIpcSession, pathsEqual } from './platform/index.js';
import {
  readInstalledAppBundleVersion,
  readValidLiveIdeModelsSnapshot,
  sanitizeLiveIdeModelsSnapshot,
  type LiveIdeModelSnapshotEntry,
  type LiveIdeModelsSnapshot,
} from './pricing-catalog-runtime.js';
import { acquireProcessLease, type ProcessLease } from './process-lock.js';
import {
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  checkLatestGitHubRelease,
  type ReleaseUpdateCheckResult,
} from './release-update-checker.js';
import {
  ReleaseUpdateDownloader,
  parseSha256SidecarText,
  resolveWindowsUpdateCacheDir,
  type ReleaseUpdateDownloadStatus,
} from './release-update-downloader.js';
import { cancelReleaseUpdateDownloadIfLoaded } from './ipc/handlers/read-system.js';
import { isAutoQuotaRefreshMinutes, toRemoteQuotaCandidates } from './remote-env-coordinator.js';
import { closeSqliteReadPool } from './sqlite-read.js';

export {
  readInstalledAppBundleVersion,
  readValidLiveIdeModelsSnapshot,
  sanitizeLiveIdeModelsSnapshot,
  isAutoQuotaRefreshMinutes,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
  projectQuotaContract,
  canonicalPayload,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  checkLatestGitHubRelease,
  ReleaseUpdateDownloader,
  parseSha256SidecarText,
  resolveWindowsUpdateCacheDir,
  sendIpcRequestToEndpoint,
  request,
  resolveUnsavedLiveSubscriptionTier,
  refreshStandbyAccountViaRemoteSsh,
  buildDashboardAggregate,
  detectActivePbConversationWrite,
};
export type {
  LiveIdeModelSnapshotEntry,
  LiveIdeModelsSnapshot,
  ReleaseUpdateCheckResult,
  ReleaseUpdateDownloadStatus,
  DashboardAggregateDeps,
  DashboardAggregate,
};

export function isManualOnlyQuotaRefreshConfiguredFor(
  accountsManager: Pick<AccountsManager, 'getConfiguredQuotaRefreshMinutes'>
): boolean {
  return !isAutoQuotaRefreshMinutes(accountsManager.getConfiguredQuotaRefreshMinutes());
}

async function run() {
  const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const loaded = await loadBootstrapCliConfig(process.argv.slice(2), projectRoot);
  if (loaded.action === 'exit') return;
  const config = loaded.config;
  const { stateDir, channelStateDir, geminiDir, homeDir, appSupportDir, channel, target, explicitInstallState, fixture } = config;

  const backendLease: ProcessLease = await acquireProcessLease(join(stateDir, 'backend.lock'), 0);
  const earlySignalExit = () => {
    backendLease.releaseSync();
    process.exit(0);
  };
  process.once('exit', () => backendLease.releaseSync());
  process.once('SIGTERM', earlySignalExit);
  process.once('SIGINT', earlySignalExit);

  let stopping = false;
  let ipcListening = false;
  let servicesHandle: CoreDataServices | undefined;
  let localizationHandle: LocalizationRuntime | undefined;
  let runtimeHandle: ControllerAndRemoteRuntime | undefined;
  let controllerHandle: Controller | undefined;
  let schedulersHandle: BackgroundSchedulersHandle | undefined;
  let serverHandle: Server | undefined;
  let ipcTransportHandle: PreparedIpcTransport | undefined;
  let shutdownPromise: Promise<void> | null = null;

  const runShutdownCleanup = (options?: { releaseLease?: boolean }) => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    schedulersHandle?.disposeAll();
    try { serverHandle?.close(); } catch {}
    shutdownPromise = (async () => {
      try {
        await cancelReleaseUpdateDownloadIfLoaded().catch(() => {});
        await servicesHandle?.closeAccountLoginIfLoaded().catch(() => {});
        await runtimeHandle?.tasks.stop().catch(() => {});
        try { localizationHandle?.store.close(); } catch {}
        await controllerHandle?.stop().catch(() => {});
        await runtimeHandle?.remoteSyncCoordinator.shutdown(2000).catch(() => {});
        await servicesHandle?.usageManager.shutdown(3000).catch(() => {});
        await closeSqliteReadPool().catch(() => {});
        await servicesHandle?.awaitLiveSnapshotWriteChain().catch(() => {});
        await runtimeHandle?.awaitWriteChain().catch(() => {});
        await localizationHandle?.awaitCacheChain().catch(() => {});
      } finally {
        if (ipcListening && ipcTransportHandle) {
          await ipcTransportHandle.cleanupIpc().catch(() => {});
        } else if (ipcTransportHandle?.windowsIpcSession) {
          await cleanupIpcSession(stateDir, process.pid).catch(() => {});
        }
        if (options?.releaseLease !== false) {
          await backendLease.release().catch(() => {});
        }
      }
    })();
    return shutdownPromise;
  };

  try {
    const maybeScheduleAutoPricingSync = (
      reason: 'startup' | 'timer' | 'unpriced' | 'enabled' | 'proxy_updated',
      unpricedKeys?: string[]
    ) => schedulersHandle?.pricingSyncScheduler.schedule(reason, unpricedKeys);
    const maybeScheduleAutoDictionarySync = (
      reason: 'startup' | 'timer' | 'enabled' | 'proxy_updated'
    ) => schedulersHandle?.dictionarySyncScheduler.schedule(reason);

    const services = createCoreDataServices({
      config,
      maybeScheduleAutoPricingSync,
    });
    servicesHandle = services;
    await services.hydratePricingAndObservedModels();
    await migrateLegacyInsidersConfig(stateDir, config.configuredChannel);

    const ipcTransport = await prepareIpcTransport(stateDir);
    ipcTransportHandle = ipcTransport;

    const baseDir = fileURLToPath(new URL('../dict/', import.meta.url));
    const localization = await createLocalizationRuntime({
      stateDir,
      channelStateDir,
      baseDir,
      explicitLocaleArg: config.explicitLocaleArg,
      effectiveInitialSystemLocales: config.effectiveInitialSystemLocales,
      configuredAppLanguage: config.configuredAppLanguage,
      configuredTranslationEnabled: config.configuredTranslationEnabled,
      configuredHudEnabled: config.configuredHudEnabled,
      configuredAutoDictionarySync: config.configuredAutoDictionarySync,
      getController: () => controllerHandle,
      awaitWriteChain: async () => {
        await runtimeHandle?.awaitWriteChain();
      },
    });
    localizationHandle = localization;

    const runtime = await createControllerAndRemoteRuntime({
      config,
      services,
      localization,
      isStopping: () => stopping,
      onControllerCreated: ctrl => {
        controllerHandle = ctrl;
      },
    });
    runtimeHandle = runtime;

    const { ensureDictionaryReady, applyLocalePreference } = localization.bindController({
      controller: runtime.controller,
      usageManager: services.usageManager,
      cancelRunningDeepScan: runtime.cancelRunningDeepScan,
    });
    runtime.setEnsureDictionaryReady(ensureDictionaryReady);

    const startQuotaRefreshTask = createStartQuotaRefreshTask({
      tasks: runtime.tasks,
      controller: runtime.controller,
      accountsManager: services.accountsManager,
      remoteEnv: runtime.remoteEnv,
      onStatus: runtime.onStatus,
    });

    const ipcMetrics = { statusRequests: 0, taskPayloadReplies: 0 };
    const ipcCtx: IpcHandlerContext = {
      stateDir,
      geminiDir,
      homeDir,
      appSupportDir,
      channel,
      target,
      fixture,
      controller: runtime.controller,
      accountsManager: services.accountsManager,
      getSwitchService: services.getSwitchService,
      getAccountLogin: services.getAccountLogin,
      usageManager: services.usageManager,
      getCacheMaintenance: services.getCacheMaintenance,
      store: localization.store,
      dictionaryFeed: localization.dictionaryFeed,
      tasks: runtime.tasks,
      environmentRegistry: runtime.environmentRegistry,
      remoteSyncCoordinator: runtime.remoteSyncCoordinator,
      ipcMetrics,
      getAccountSyncedAt: () => services.getAccountSyncedAt(),
      setCachedLocalAccountSnapshot: snapshot => { runtime.remoteEnv.setCachedLocalAccountSnapshot(snapshot); },
      setCachedLocalUsageSyncedAtSec: sec => { runtime.remoteEnv.setCachedLocalUsageSyncedAtSec(sec); },
      resolveInstalledChannels: () => explicitInstallState ?? detectInstalledChannels(channel),
      probeLiveCached: opts => services.probeLiveCached(opts),
      hasLocalOAuthClientConfigured: () => services.hasLocalOAuthClientConfigured(),
      resolveActiveIdentityForIpc: () => services.resolveActiveIdentityForIpc(),
      isIdentityActiveAccount: (identity, acc) => services.isIdentityActiveAccount(identity, acc),
      projectAccountForIpcNormalized: (acc, opts) => services.projectAccountForIpcNormalized(acc, opts),
      toRemoteQuotaCandidates: sessions => toRemoteQuotaCandidates(sessions),
      scheduleExpiredQuotaCorrection: (targetId, quota, nowMs) =>
        schedulersHandle?.quotaRefreshScheduler.scheduleExpiredQuotaCorrection(targetId, quota, nowMs),
      refreshRemoteSessionsSnapshot: opts => runtime.remoteEnv.refreshRemoteSessionsSnapshot(opts),
      buildRemoteSessionsPayload: opts => runtime.remoteEnv.buildRemoteSessionsPayload(opts),
      buildUnifiedEnvironmentSnapshot: opts => runtime.buildUnifiedEnvironmentSnapshot(opts),
      onStatus: status => runtime.onStatus(status),
      syncAutoQuotaRefreshTimers: opts => schedulersHandle?.quotaRefreshScheduler.syncTimers(opts),
      syncActiveOfficialModelsToUsageManager: () => services.syncActiveOfficialModelsToUsageManager(),
      syncActiveAccountToUsageManager: forceSync => services.syncActiveAccountToUsageManager(forceSync),
      syncRemoteTargetStateAndMaybeTriggerSync: () => runtime.remoteEnv.syncRemoteTargetStateAndMaybeTriggerSync(),
      runBoundedRemoteSyncForDemand: (maxWaitMs, signal) => runtime.remoteEnv.runBoundedRemoteSyncForDemand(maxWaitMs, signal),
      buildPricingCatalogPayload: () => services.buildPricingCatalogPayload(),
      startQuotaRefreshTask: opts => startQuotaRefreshTask(opts),
      recommendationPreview: (cfg, cached) => services.recommendationPreview(cfg, cached),
      saveRuntimePreferences: patch => localization.saveRuntimePreferences(patch),
      applyLocalePreference: (requested, resolved, options) => applyLocalePreference(requested, resolved, options),
      ensureDictionaryReady: () => ensureDictionaryReady(),
      ensureDictionaryFeedHydrated: () => localization.ensureDictionaryFeedHydrated(),
      setExplicitTranslationPreference: enabled => localization.setExplicitTranslationPreference(enabled),
      cancelRunningDeepScan: () => runtime.cancelRunningDeepScan(),
      maybeScheduleAutoPricingSync: (reason, unpricedKeys) => maybeScheduleAutoPricingSync(reason, unpricedKeys),
      maybeScheduleAutoDictionarySync: reason => maybeScheduleAutoDictionarySync(reason),
      awaitWriteAndCacheChains: async () => {
        await runtime.awaitWriteChain();
        await localization.awaitCacheChain();
      },
      awaitWriteChain: () => runtime.awaitWriteChain(),
      runShutdownCleanup: opts => runShutdownCleanup(opts),
    };

    const ipcServer = createIpcServer({
      stateDir,
      transport: ipcTransport,
      ipcCtx,
      isStopping: () => stopping,
    });
    serverHandle = ipcServer.server;

    schedulersHandle = startBackgroundSchedulers({
      stateDir,
      usageManager: services.usageManager,
      dictionaryFeed: localization.dictionaryFeed,
      controller: runtime.controller,
      accountsManager: services.accountsManager,
      tasks: runtime.tasks,
      remoteEnv: runtime.remoteEnv,
      hasLocalOAuthClientConfigured: services.hasLocalOAuthClientConfigured,
      resolveActiveIdentityForIpc: services.resolveActiveIdentityForIpc,
      startQuotaRefreshTask,
      persistLiveIdeModelsIfPresent: services.persistLiveIdeModelsIfPresent,
      isStopping: () => stopping,
      isFixture: () => Boolean(fixture),
    });

    await ipcServer.listen();
    ipcListening = true;

    const stop = async (code = 0) => {
      if (stopping) {
        await shutdownPromise?.catch(() => {});
        return;
      }
      stopping = true;
      await ipcServer.awaitCommandChain();
      await runShutdownCleanup();
      process.exit(code);
    };
    process.off('SIGTERM', earlySignalExit);
    process.off('SIGINT', earlySignalExit);
    process.on('SIGTERM', () => void stop());
    process.on('SIGINT', () => void stop());
    if (process.argv.includes('--parent-stdin-lifeline')) {
      process.stdin.resume();
      process.stdin.once('end', () => void stop());
      process.stdin.once('close', () => void stop());
    }
    // A single bad payload must not take the whole localisation helper down; log it and keep serving.
    process.on('uncaughtException', error => {
      console.error(`[GravityBox] ${sanitizeError(error?.stack ?? error?.message ?? bt('main.uncaught_exception'))}`);
      if (stopping) {
        backendLease.releaseSync();
        process.exit(1);
      }
    });
    process.on('unhandledRejection', reason => {
      console.error(`[GravityBox] ${reason instanceof Error ? sanitizeError(reason.message) : bt('main.unhandled_rejection')}`);
    });

    await runtime.hydrateStartupSnapshots();
    services.drainSwitchRecoveryIfPresent();
    runtime.onStatus(runtime.controller.snapshot());
    const hasStartupUsageSource = async (): Promise<boolean> => {
      if (
        existsSync(join(stateDir, 'usage-ledger-v2.sqlite')) ||
        existsSync(join(stateDir, 'usage-ledger.json'))
      ) {
        return true;
      }
      try {
        const convDir = join(geminiDir, 'antigravity', 'conversations');
        const entries = await readdir(convDir);
        return entries.length > 0;
      } catch {
        return false;
      }
    };
    void hasStartupUsageSource()
      .then(hasData => (hasData ? services.usageManager.getUsageSummary(false) : null))
      .then(summary => {
        if (!summary) return;
        if (summary.available_environments) {
          runtime.remoteEnv.setCachedAvailableEnvironments(summary.available_environments);
        }
        if (summary.generated_at && summary.generated_at > 0) {
          runtime.remoteEnv.setCachedLocalUsageSyncedAtSec(summary.generated_at);
        }
        if (!stopping) runtime.onStatus(runtime.controller.snapshot());
      })
      .catch(() => {});
    await runtime.controller.start();
    const retentionTimer = setTimeout(() => {
      if (stopping) return;
      void runStateDirRetentionMaintenance(stateDir).catch((error) => {
        warnThrottled('maintenance', 'state dir retention maintenance failed', error);
      });
    }, 15_000);
    retentionTimer.unref?.();
  } catch (error) {
    await runShutdownCleanup({ releaseLease: true });
    throw error;
  }
}

// 仅作为入口脚本直接运行时启动助手；被测试/工具 import 时只暴露纯函数，避免误启动真实 socket。
// 同路径与 realpath 双判定：经由符号链接路径启动（npm start/打包安装目录）也必须正常运行。
function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  if (pathsEqual(resolve(entry), modulePath)) return true;
  try {
    return pathsEqual(realpathSync(entry), realpathSync(modulePath));
  } catch {
    return false;
  }
}

if (process.env.GRAVITYBOX_IMPORT_ONLY !== '1' && isDirectEntry()) {
  run().catch(error => {
    console.error(`[GravityBox] ${sanitizeError((error as Error)?.message ?? bt('main.startup_failed'))}`);
    process.exitCode = 1;
  });
}
