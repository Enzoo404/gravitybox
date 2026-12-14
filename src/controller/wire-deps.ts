import type { CDP } from '../cdp.js';
import type { Endpoint, PageServiceKind } from '../discovery.js';
import type { Dictionary } from '../dictionary.js';
import type { RemoteWindowVerification } from '../ssh-context.js';
import type { AssistantStatus, PageSession, TranslateFn } from './types.js';
import { PreflightProbe } from './preflight-probe.js';
import { LocalizationCoordinator } from './localization-coordinator.js';
import { HudCoordinator } from './hud-coordinator.js';
import { CdpSessionManager } from './cdp-session-manager.js';

export interface ControllerOptions {
  appPath: string;
  profile: string;
  fixture?: { port: number; origin: string };
  dictionary: Dictionary;
  stateDir?: string;
  geminiDir?: string;
  inspectPort?: number; // Deprecated: never opens a main-process inspector.
  shortcutEnabled?: boolean;
  hudEnabled?: boolean;
  privacyMaskAccounts?: boolean;
  initiallyPaused?: boolean;
  locale?: string;
  configuredLanguage?: string;
  hasTargetDictionary?: boolean;
  reloadDictionary?: () => Promise<void>;
  selectDictionary?: (version: string) => Promise<Dictionary>;
  isAppRunning?: () => Promise<boolean>;
  discoverEndpoint?: (appPath: string, profile: string) => Promise<Endpoint | undefined>;
  inspectAppBundle?: (appPath: string) => Promise<{ version: string; legacyPatch: boolean }>;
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
  isPaused: () => boolean;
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
  localization: LocalizationCoordinator;
  preflightProbe: PreflightProbe;
} {
  const { options } = host;
  let hud!: HudCoordinator;
  let localization!: LocalizationCoordinator;

  const sessions = new CdpSessionManager({
    appPath: options.appPath,
    profile: options.profile,
    fixture: options.fixture,
    isAppRunning: options.isAppRunning,
    discoverEndpoint: options.discoverEndpoint,
    inspectAppBundle: options.inspectAppBundle,
    verifyPage: options.verifyPage,
    inspectPage: options.inspectPage,
    verifyRemoteWindow: options.verifyRemoteWindow,
    verifyRemoteBundle: (cdp, contextId, appVersion) => localization.verifyRemoteBundleHash(cdp, contextId, appVersion),
    getStatus: () => host.getStatus(),
    isObserveOnly: () => host.isObserveOnly(),
    isDormant: () => host.isDormant(),
    isHudEnabled: () => host.isHudEnabled(),
    getBootScript: (url, session) => host.boot(url, session),
    getRegistrationMeta: session => ({
      verifiedBundle: localization.verifiedBundle(session),
      fullTranslation: localization.shouldUseFullTranslation(session),
    }),
    onEndpointConnected: async endpoint => {
      if (options.selectDictionary) {
        const dictionary = await options.selectDictionary(endpoint.appVersion);
        options.dictionary = dictionary;
        const status = host.getStatus();
        status.dictionaryVersion = dictionary.version;
        status.entries = Object.keys(dictionary.entries).length;
        host.clearBootCaches();
      }
      const status = host.getStatus();
      status.dictionaryBaseVersion = localization.getDictionaryBaseVersion(endpoint.appVersion);
      status.unverifiedVersion = !localization.effectiveVerifiedStatus();
    },
    onTargetAttached: async session => {
      if (host.isHudEnabled()) {
        await hud.attachBridge(session);
      }
    },
    onTargetDetached: targetId => hud.detachTarget(targetId),
    onTargetContextCleared: targetId => hud.detachTargetPanes(targetId),
    onTargetOriginChanged: (targetId, origin) => hud.updateTargetOrigin(targetId, origin),
    onLanguageChanged: (session, mode) => {
      session.languageMode = mode;
      host.publish();
      if (host.isHudEnabled()) {
        void hud.refreshAllForLocaleChange();
      }
    },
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

  localization = new LocalizationCoordinator({
    getPages: () => sessions.pages,
    getEndpoint: () => sessions.endpoint,
    getStatus: () => host.getStatus(),
    getDictionary: () => options.dictionary,
    setDictionary: dictionary => { options.dictionary = dictionary; },
    getLocale: () => host.getLocale(),
    getEffectiveHudLocale: () => host.getEffectiveHudLocale(),
    isPaused: () => host.isPaused(),
    isHudEnabled: () => host.isHudEnabled(),
    isDormant: () => host.isDormant(),
    isStopped: () => sessions.stopped,
    isShortcutEnabled: () => options.shortcutEnabled !== false,
    setShortcutEnabled: enabled => { options.shortcutEnabled = enabled; },
    getFixture: () => options.fixture,
    getAppPath: () => options.appPath,
    getProfile: () => options.profile,
    getStateDir: () => options.stateDir,
    activeAppPath: () => sessions.activeAppPath(),
    checkPageService: (url, appPath) => sessions.checkPageService(url, appPath),
    ensureIsolatedContext: (session, frameId) => sessions.ensureIsolatedContext(session, frameId),
    evaluateInIsolatedWorld: (session, contextId, navGeneration, expression) =>
      sessions.evaluateInIsolatedWorld(session, contextId, navGeneration, expression),
    applyDocumentRegistration: session => sessions.applyDocumentRegistration(session),
    refreshRegistration: session => sessions.refreshRegistration(session),
    queueBootstrap: (session, reportUnhandledError) => host.queueBootstrap(session, reportUnhandledError),
    clearSharedBootCache: () => hud.clearBootCache(),
    publish: (mode, message) => host.publish(mode, message),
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

  return { sessions, hud, localization, preflightProbe };
}
