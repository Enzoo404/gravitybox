import type { CDP } from '../cdp.js';
import type { Endpoint, PageServiceKind } from '../discovery.js';
import type { RemoteWindowVerification } from '../ssh-context.js';
import type { AssistantStatus, PageSession, TranslateFn } from './types.js';
import { PreflightProbe } from './preflight-probe.js';
import { HudCoordinator } from './hud-coordinator.js';
import { isValidExecutionContextId } from '../cdp.js';
import { CdpSessionManager } from './cdp-session-manager.js';
import { RemoteBundleVerifier } from './remote-bundle-verify.js';

export interface ControllerOptions {
  appPath: string;
  profile: string;
  fixture?: { port: number; origin: string };
  stateDir?: string;
  geminiDir?: string;
  inspectPort?: number; // Deprecated: never opens a main-process inspector.
  hudEnabled?: boolean;
  privacyMaskAccounts?: boolean;
  locale?: string;
  configuredLanguage?: string;
  knownBundleHashes?: ReadonlySet<string>;
  fetchLocalBundleSha?: (origin: string) => Promise<string>;
  fetchRemoteBundleHash?: (cdp: Pick<CDP, 'evaluate'>, contextId: number) => Promise<{ hash: string; bytes: number }>;
  isAppRunning?: () => Promise<boolean>;
  discoverEndpoint?: (appPath: string, profile: string) => Promise<Endpoint | undefined>;
  inspectAppBundle?: (appPath: string) => Promise<{ version: string }>;
  verifyPage?: (url: string, appPath: string) => Promise<boolean>;
  inspectPage?: (url: string, appPath: string) => Promise<PageServiceKind>;
  verifyRemoteWindow?: (params: {
    appVersion: string;
    antigravityPid: number;
    url: string;
    cdp: CDP;
    browserContextId?: string;
    localBrowserContextIds: ReadonlySet<string>;
  }) => Promise<RemoteWindowVerification>;
  onStatus: (status: AssistantStatus) => void;
}

export interface ControllerWireHost {
  options: ControllerOptions;
  getStatus: () => AssistantStatus;
  getLocale: () => string;
  getEffectiveHudLocale: () => string;
  isHudEnabled: () => boolean;
  isObserveOnly: () => boolean;
  isDormant: () => boolean;
  boot: (url: string, session?: PageSession) => string;
  clearBootCaches: () => void;
  queueBootstrap: (session: PageSession, reportUnhandledError?: boolean) => Promise<void>;
  handleSyncCompleted: () => void;
  getActiveSshWindowsSummary: () => { count: number; hosts: string[] };
  publish: (mode?: string, message?: string) => void;
  t: TranslateFn;
}

export function wireControllerCoordinators(host: ControllerWireHost): {
  sessions: CdpSessionManager;
  hud: HudCoordinator;
  remoteBundleVerifier: RemoteBundleVerifier;
  preflightProbe: PreflightProbe;
} {
  const { options } = host;
  let hud!: HudCoordinator;
  let sessions!: CdpSessionManager;

  const remoteBundleVerifier = new RemoteBundleVerifier({
    getLocalOrigins: () => {
      const origins: string[] = [];
      for (const page of sessions.pages.values()) {
        if (page.sourceKind === 'remote' || page.detaching) continue;
        try {
          const origin = new URL(page.url).origin;
          if (origin && origin !== 'null' && !origins.includes(origin)) {
            origins.push(origin);
          }
        } catch {}
      }
      return origins;
    },
    getLocalCdpSessions: () => {
      const list: Array<{ origin: string; cdp: Pick<import('../cdp.js').CDP, 'evaluate'>; contextId: number }> = [];
      for (const page of sessions.pages.values()) {
        if (page.sourceKind === 'remote' || page.detaching || !isValidExecutionContextId(page.contextId)) continue;
        try {
          const origin = new URL(page.url).origin;
          if (origin && origin !== 'null') {
            list.push({ origin, cdp: page.cdp, contextId: page.contextId });
          }
        } catch {}
      }
      return list;
    },
    getCachedLocalBundleSha: () => host.getStatus().bundleSha256,
    setCachedLocalBundleSha: sha => {
      host.getStatus().bundleSha256 = sha;
    },
    knownBundleHashes: options.knownBundleHashes,
    fetchLocalSha: options.fetchLocalBundleSha,
    fetchRemoteHash: options.fetchRemoteBundleHash,
  });

  sessions = new CdpSessionManager({
    appPath: options.appPath,
    profile: options.profile,
    fixture: options.fixture,
    isAppRunning: options.isAppRunning,
    discoverEndpoint: options.discoverEndpoint,
    inspectAppBundle: options.inspectAppBundle,
    verifyPage: options.verifyPage,
    inspectPage: options.inspectPage,
    verifyRemoteWindow: options.verifyRemoteWindow,
    verifyRemoteBundle: (cdp, contextId, _appVersion, expectedOrigin) =>
      remoteBundleVerifier.verifyRemoteBundleHash(cdp, contextId, expectedOrigin),
    getStatus: () => host.getStatus(),
    isObserveOnly: () => host.isObserveOnly(),
    isDormant: () => host.isDormant(),
    isHudEnabled: () => host.isHudEnabled(),
    getBootScript: (url, session) => host.boot(url, session),
    onEndpointConnected: async () => {
      remoteBundleVerifier.clear();
    },
    onTargetAttached: async session => {
      if (host.isHudEnabled()) {
        await hud.attachBridge(session);
      }
    },
    onTargetDetached: targetId => hud.detachTarget(targetId),
    onTargetContextCleared: targetId => hud.detachTargetPanes(targetId),
    onTargetOriginChanged: (targetId, origin) => hud.updateTargetOrigin(targetId, origin),
    onHudBridgeBinding: (targetId, payload) => hud.handleRawBindingPayload(targetId, payload),
    onQueueBootstrap: (session, reportUnhandledError) => host.queueBootstrap(session, reportUnhandledError),
    onSyncCompleted: () => host.handleSyncCompleted(),
    publish: (mode, message) => host.publish(mode, message),
    t: (key, params) => host.t(key, params),
  });

  hud = new HudCoordinator({
    geminiDir: options.geminiDir,
    stateDir: options.stateDir,
    privacyMaskAccounts: options.privacyMaskAccounts === true,
    getEndpoint: () => sessions.endpoint,
    getFixture: () => options.fixture,
    getEffectiveHudLocale: () => host.getEffectiveHudLocale(),
    isHudEnabled: () => host.isHudEnabled(),
    isStopped: () => sessions.stopped,
    activeAppPath: () => sessions.activeAppPath(),
    checkPageService: (url, appPath) => sessions.checkPageService(url, appPath),
    ensureIsolatedContext: (session, frameId) => sessions.ensureIsolatedContext(session, frameId),
    evaluateInIsolatedWorld: (session, contextId, navGeneration, expression) =>
      sessions.evaluateInIsolatedWorld(session, contextId, navGeneration, expression),
    scheduleSync: delayMs => sessions.scheduleSync(delayMs),
    t: (key, params) => host.t(key, params),
  });

  const preflightProbe = new PreflightProbe({
    getPages: () => sessions.pages.values(),
    getEndpoint: () => sessions.endpoint,
    discoverEndpoint: () => sessions.discoverEndpoint(options.appPath, options.profile),
    getActiveSshWindowsSummary: () => host.getActiveSshWindowsSummary(),
    invokeIsolatedEvaluate: (cdp, expression, contextId) => sessions.invokeIsolatedEvaluate(cdp, expression, contextId),
    t: (key, params) => host.t(key, params),
  });

  return { sessions, hud, remoteBundleVerifier, preflightProbe };
}
