import type { CoverageReport } from './coverage.js';
import { isValidExecutionContextId, type CDP } from './cdp.js';
import {
  allowedTarget,
  type Endpoint,
  type PageServiceKind,
} from './discovery.js';
import type { Dictionary } from './dictionary.js';
import { normalizeLocale, translate } from './i18n.js';
import type { RemoteWindowVerification } from './ssh-context.js';
import type { LiveLanguageServerStatus, QuotaData } from './accounts.js';
import {
  StaleExecutionContextError,
  type RemoteSessionConnectionState,
  type RemoteSessionState,
  type ConnectedRemoteRpcTarget,
  type AssistantStatus,
  type ConnectionState,
  type HudState,
  type LocalizationState,
  type PageSession,
} from './controller/types.js';
import { PreflightProbe } from './controller/preflight-probe.js';
import { LocalizationCoordinator } from './controller/localization-coordinator.js';
import { HudCoordinator } from './controller/hud-coordinator.js';
import { CdpSessionManager } from './controller/cdp-session-manager.js';

export type {
  RemoteSessionConnectionState,
  RemoteSessionState,
  ConnectedRemoteRpcTarget,
  AssistantStatus,
  ConnectionState,
  HudState,
  LocalizationState,
  PageSession,
};

const UPSTREAM_LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

export function normalizeUpstreamLocaleTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replaceAll('_', '-');
  if (!trimmed || trimmed.length > 32) return null;
  return UPSTREAM_LOCALE_TAG_RE.test(trimmed) ? trimmed : null;
}

export function isUpstreamNativeChinese(locale: string | null | undefined): boolean {
  return typeof locale === 'string' && /^zh(?:$|[-_])/i.test(locale.trim());
}

export function deriveOrthogonalStatusStates(input: {
  mode: string;
  windows: number;
  paused: boolean;
  hudEnabled: boolean;
  locale: string;
  hasTargetDictionary: boolean;
  isVerified: boolean;
  upstreamNativeLocalized?: boolean;
}): {
  connectionState: ConnectionState;
  localizationState: LocalizationState;
  hudState: HudState;
} {
  const { mode, windows, paused, hudEnabled, locale, hasTargetDictionary, isVerified, upstreamNativeLocalized } = input;
  let connectionState: ConnectionState;
  if (mode === 'stopped') connectionState = 'stopped';
  else if (mode === 'error') connectionState = 'error';
  else if (mode === 'debug-port-missing') connectionState = 'debug_port_missing';
  else if (windows > 0) connectionState = 'connected';
  else if (mode === 'waiting-window') connectionState = 'waiting_window';
  else if (mode === 'starting') connectionState = 'starting';
  else connectionState = 'waiting_app';

  let localizationState: LocalizationState;
  if (mode === 'legacy-blocked') localizationState = 'legacy_blocked';
  else if (locale === 'en' || !hasTargetDictionary) localizationState = 'disabled_by_locale';
  else if (paused) localizationState = 'paused';
  else if (upstreamNativeLocalized) localizationState = 'native_upstream';
  else if (mode === 'unsupported') localizationState = 'unsupported';
  else if (mode === 'adaptive' || !isVerified) localizationState = 'adaptive';
  else localizationState = 'active';

  const hudState: HudState = !hudEnabled
    ? 'disabled'
    : connectionState === 'connected'
      ? 'active'
      : 'idle';

  return { connectionState, localizationState, hudState };
}

export class Controller {
  private paused = false;
  private locale = 'zh-Hans';
  private configuredLanguage = 'zh-Hans';
  private hasTargetDictionary = true;
  private hudEnabled = true;
  private controlChain: Promise<void> = Promise.resolve();

  private readonly sessions: CdpSessionManager;
  private readonly localization: LocalizationCoordinator;
  private readonly hud: HudCoordinator;
  private readonly preflightProbe: PreflightProbe;

  status: AssistantStatus;

  private get observeOnly() { return this.paused && !this.hudEnabled; }
  private get hudOnly() { return this.paused && this.hudEnabled; }
  private get dormant() { return this.observeOnly; }

  /** @internal 兼容测试直接检查/注入内部句柄 */
  public get pages() { return this.sessions.pages; }
  public get endpoint() { return this.sessions.endpoint; }
  public set endpoint(value: Endpoint | undefined) { this.sessions.endpoint = value; }
  public get browser() { return this.sessions.browser; }
  public set browser(value: CDP | undefined) { this.sessions.browser = value; }
  public get remoteSessions() { return this.sessions.remoteRegistry.remoteSessions; }
  public get engine() { return this.localization.engine; }
  public set engine(value: string) { this.localization.engine = value; }
  public get runtimeId() { return this.localization.runtimeId; }
  public set runtimeId(value: string) { this.localization.runtimeId = value; }
  public get bundleCache() { return this.localization.bundleCache; }
  public set bundleCache(value: LocalizationCoordinator['bundleCache']) { this.localization.bundleCache = value; }
  public get coverage() { return this.localization.coverage; }
  public set coverage(value: CoverageReport | undefined) { this.localization.coverage = value; }
  public get hudRuntime() { return this.hud.hudRuntime; }
  public set hudRuntime(value: string) { this.hud.hudRuntime = value; }
  public get hudRuntimeId() { return this.hud.hudRuntimeId; }
  public set hudRuntimeId(value: string) { this.hud.hudRuntimeId = value; }
  public get reconnectionDelay() { return this.sessions.reconnectionDelay; }
  public set reconnectionDelay(value: number) { this.sessions.reconnectionDelay = value; }
  public get unverifiedLocalRetries() { return this.sessions.unverifiedLocalRetries; }
  public get pendingRemoteTargets() { return this.sessions.pendingRemoteTargets; }

  private effectiveStatusLocale(): string {
    return this.locale;
  }

  private effectiveHudLocale(): string {
    if (this.options.fixture && this.paused) return 'en';
    return this.locale;
  }

  private t(key: string, params?: Record<string, string | number | boolean | null | undefined>): string {
    return translate(this.effectiveStatusLocale(), key, params, { namespace: 'backend' });
  }

  private enqueueControl<T>(task: () => Promise<T>): Promise<T> {
    const run = this.controlChain.catch(() => {}).then(task);
    this.controlChain = run.then(() => {}, () => {});
    return run;
  }

  constructor(private options: {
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
  }) {
    const initialLocale = normalizeLocale(options.locale ?? '') ?? (options.initiallyPaused ? 'en' : 'zh-Hans');
    this.locale = initialLocale;
    this.configuredLanguage = options.configuredLanguage ?? initialLocale;
    this.hasTargetDictionary = options.hasTargetDictionary ?? (initialLocale !== 'en');
    this.paused = options.initiallyPaused === true || initialLocale === 'en' || !this.hasTargetDictionary;
    this.hudEnabled = options.hudEnabled !== false;

    const effectiveLocale = this.effectiveStatusLocale();
    const initialOrthogonal = deriveOrthogonalStatusStates({
      mode: 'starting',
      windows: 0,
      paused: this.paused,
      hudEnabled: this.hudEnabled,
      locale: this.locale,
      hasTargetDictionary: this.hasTargetDictionary,
      isVerified: true,
    });
    this.status = {
      schema: 1,
      mode: 'starting',
      connectionState: initialOrthogonal.connectionState,
      localizationState: initialOrthogonal.localizationState,
      hudState: initialOrthogonal.hudState,
      upstreamLocale: null,
      message: this.t('status.starting'),
      windows: 0,
      sshWindows: 0,
      sshWindowsCount: 0,
      activeSshHosts: [],
      focusedContextKey: 'local',
      remoteObservedVersion: 0,
      dictionaryVersion: options.dictionary.version,
      entries: Object.keys(options.dictionary.entries).length,
      errors: [],
      rssMB: 0,
      updatedAt: '',
      pid: process.pid,
      menuHooked: false,
      translationEnabled: !this.paused,
      hudEnabled: this.hudEnabled,
      locale: effectiveLocale,
      configuredLanguage: this.configuredLanguage,
    };

    this.sessions = new CdpSessionManager({
      appPath: options.appPath,
      profile: options.profile,
      fixture: options.fixture,
      isAppRunning: options.isAppRunning,
      discoverEndpoint: options.discoverEndpoint,
      inspectAppBundle: options.inspectAppBundle,
      verifyPage: options.verifyPage,
      inspectPage: options.inspectPage,
      verifyRemoteWindow: options.verifyRemoteWindow,
      verifyRemoteBundle: (cdp, contextId, appVersion) => this.localization.verifyRemoteBundleHash(cdp, contextId, appVersion),
      getStatus: () => this.status,
      isObserveOnly: () => this.observeOnly,
      isDormant: () => this.dormant,
      isHudEnabled: () => this.hudEnabled,
      getBootScript: (url, session) => this.boot(url, session),
      getRegistrationMeta: session => ({
        verifiedBundle: this.localization.verifiedBundle(session),
        fullTranslation: this.localization.shouldUseFullTranslation(session),
      }),
      onEndpointConnected: async endpoint => {
        if (this.options.selectDictionary) {
          const dictionary = await this.options.selectDictionary(endpoint.appVersion);
          this.options.dictionary = dictionary;
          this.status.dictionaryVersion = dictionary.version;
          this.status.entries = Object.keys(dictionary.entries).length;
          this.clearBootCaches();
        }
        this.status.dictionaryBaseVersion = this.localization.getDictionaryBaseVersion(endpoint.appVersion);
        this.status.unverifiedVersion = !this.localization.effectiveVerifiedStatus();
      },
      onTargetAttached: async session => {
        if (this.hudEnabled) {
          await this.hud.attachBridge(session);
        }
      },
      onTargetDetached: targetId => this.hud.detachTarget(targetId),
      onTargetContextCleared: targetId => this.hud.detachTargetPanes(targetId),
      onTargetOriginChanged: (targetId, origin) => this.hud.updateTargetOrigin(targetId, origin),
      onLanguageChanged: (session, mode) => {
        session.languageMode = mode;
        this.publish();
        if (this.hudEnabled) {
          void this.hud.refreshAllForLocaleChange();
        }
      },
      onHudBridgeBinding: (targetId, payload) => this.hud.handleRawBindingPayload(targetId, payload),
      onQueueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      onSyncCompleted: () => this.handleSyncCompleted(),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    });

    this.hud = new HudCoordinator({
      geminiDir: options.geminiDir,
      stateDir: options.stateDir,
      privacyMaskAccounts: options.privacyMaskAccounts === true,
      getEndpoint: () => this.sessions.endpoint,
      getFixture: () => this.options.fixture,
      getEffectiveHudLocale: () => this.effectiveHudLocale(),
      isHudEnabled: () => this.hudEnabled,
      isStopped: () => this.sessions.stopped,
      activeAppPath: () => this.sessions.activeAppPath(),
      checkPageService: (url, appPath) => this.sessions.checkPageService(url, appPath),
      ensureIsolatedContext: (session, frameId) => this.sessions.ensureIsolatedContext(session, frameId),
      evaluateInIsolatedWorld: (session, contextId, navGeneration, expression) =>
        this.sessions.evaluateInIsolatedWorld(session, contextId, navGeneration, expression),
      scheduleSync: delayMs => this.sessions.scheduleSync(delayMs),
      t: (key, params) => this.t(key, params),
    });

    this.localization = new LocalizationCoordinator({
      getPages: () => this.sessions.pages,
      getEndpoint: () => this.sessions.endpoint,
      getStatus: () => this.status,
      getDictionary: () => this.options.dictionary,
      setDictionary: dictionary => { this.options.dictionary = dictionary; },
      getLocale: () => this.locale,
      getEffectiveHudLocale: () => this.effectiveHudLocale(),
      isPaused: () => this.paused,
      isHudEnabled: () => this.hudEnabled,
      isDormant: () => this.dormant,
      isStopped: () => this.sessions.stopped,
      isShortcutEnabled: () => this.options.shortcutEnabled !== false,
      setShortcutEnabled: enabled => { this.options.shortcutEnabled = enabled; },
      getFixture: () => this.options.fixture,
      getAppPath: () => this.options.appPath,
      getProfile: () => this.options.profile,
      getStateDir: () => this.options.stateDir,
      activeAppPath: () => this.sessions.activeAppPath(),
      checkPageService: (url, appPath) => this.sessions.checkPageService(url, appPath),
      ensureIsolatedContext: (session, frameId) => this.sessions.ensureIsolatedContext(session, frameId),
      evaluateInIsolatedWorld: (session, contextId, navGeneration, expression) =>
        this.sessions.evaluateInIsolatedWorld(session, contextId, navGeneration, expression),
      applyDocumentRegistration: session => this.sessions.applyDocumentRegistration(session),
      refreshRegistration: session => this.sessions.refreshRegistration(session),
      queueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      clearSharedBootCache: () => this.hud.clearBootCache(),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    });

    this.preflightProbe = new PreflightProbe({
      getPages: () => this.sessions.pages.values(),
      getEndpoint: () => this.sessions.endpoint,
      discoverEndpoint: () => this.sessions.discoverEndpoint(this.options.appPath, this.options.profile),
      getActiveSshWindowsSummary: () => this.getActiveSshWindowsSummary(),
      invokeIsolatedEvaluate: (cdp, expression, contextId) => this.sessions.invokeIsolatedEvaluate(cdp, expression, contextId),
      t: (key, params) => this.t(key, params),
    });
  }

  private clearBootCaches(): void {
    this.hud.clearBootCache();
    this.localization.clearBootCache();
  }

  private boot(url: string, session?: PageSession): string {
    if (this.hudOnly) return this.hud.bootHud(url, true);
    if (session?.upstreamNativeLocalized) {
      return this.hudEnabled ? this.hud.bootHud(url, true) : '';
    }
    const engineSource = this.localization.bootEngine(url, session, { shellValidated: false });
    if (!this.hudEnabled) return engineSource;
    return `${engineSource}\n${this.hud.bootHud(url, false)}`;
  }

  private publish(mode?: string, message?: string): void {
    if (mode) this.status.mode = mode;
    if (message) this.status.message = message;
    const effectiveLocale = this.effectiveStatusLocale();
    const isVerified = this.localization.effectiveVerifiedStatus();
    const windowCount = this.sessions.pages.size;
    const pages = [...this.sessions.pages.values()];
    const localUpstreamLocale = pages.find(p => p.sourceKind !== 'remote' && p.upstreamLocale)?.upstreamLocale;
    const anyUpstreamLocale = pages.find(p => p.upstreamLocale)?.upstreamLocale;
    this.status.upstreamLocale = localUpstreamLocale ?? anyUpstreamLocale ?? null;
    const allUpstreamNativeLocalized =
      pages.length > 0 && pages.every(p => p.upstreamNativeLocalized === true);
    const orthogonal = deriveOrthogonalStatusStates({
      mode: this.status.mode,
      windows: windowCount,
      paused: this.paused,
      hudEnabled: this.hudEnabled,
      locale: this.locale,
      hasTargetDictionary: this.hasTargetDictionary,
      isVerified,
      upstreamNativeLocalized: allUpstreamNativeLocalized,
    });
    this.status.connectionState = orthogonal.connectionState;
    this.status.localizationState = orthogonal.localizationState;
    this.status.hudState = orthogonal.hudState;
    this.status.translationEnabled = !this.paused;
    this.status.hudEnabled = this.hudEnabled;
    this.status.locale = effectiveLocale;
    this.status.configuredLanguage = this.configuredLanguage;
    this.status.windows = windowCount;
    const sshSummary = this.getActiveSshWindowsSummary();
    this.status.sshWindows = sshSummary.count;
    this.status.sshWindowsCount = sshSummary.count;
    this.status.activeSshHosts = sshSummary.hosts;
    this.status.focusedContextKey = this.getFocusedContextKey();
    this.status.remoteObservedVersion = this.getRemoteObservedVersion();
    this.status.unverifiedVersion = !isVerified;
    const bundleStats = this.localization.getBundleStats();
    this.status.bundleReads = bundleStats.reads;
    this.status.bundleBytes = bundleStats.bytes;
    const modes = new Set([...this.sessions.pages.values()].map(p => p.languageMode ?? (this.paused ? 'en' : 'zh')));
    this.status.languageMode = modes.size > 1 ? 'mixed' : ([...modes][0] ?? (this.paused ? 'en' : 'zh'));
    this.status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    this.status.updatedAt = new Date().toISOString();
    this.options.onStatus({ ...this.status });
  }

  private handleSyncCompleted(): void {
    try {
      const isVerified = this.localization.effectiveVerifiedStatus();
      const defaultMode = this.paused
        ? 'paused'
        : this.sessions.pages.size
          ? isVerified
            ? 'connected'
            : 'adaptive'
          : 'waiting-window';
      const defaultMsg = this.paused
        ? this.t('status.paused')
        : this.sessions.pages.size
          ? isVerified
            ? this.t('status.connected_watch')
            : this.status.newStringsCount
              ? this.t('status.connected_adaptive_new', {
                  version: this.sessions.endpoint?.appVersion ?? '',
                  count: this.status.newStringsCount,
                })
              : this.t('status.connected_adaptive', { version: this.sessions.endpoint?.appVersion ?? '' })
          : this.t('status.waiting_supported_window');
      this.publish(defaultMode, defaultMsg);

      const localSession = [...this.sessions.pages.values()].find(s => s.sourceKind !== 'remote');
      if (this.localization.shouldInspectBundleInBackground(localSession)) {
        try {
          const origin = new URL(localSession!.url).origin;
          const initialBundle = this.localization.initialBundle;
          this.localization.initialBundle = undefined;
          void this.inspectBundleInBackground(origin, this.sessions.endpoint!.appVersion, initialBundle);
        } catch {}
      }
    } finally {
      this.localization.initialBundle = undefined;
    }
  }

  public async start(): Promise<void> {
    await Promise.all([this.localization.loadRuntime(), this.hud.loadRuntime()]);
    this.sessions.watchProfiles();
    await this.sessions.tryConnect();
  }

  public async sync(): Promise<void> {
    return this.sessions.sync();
  }

  /** @internal 兼容测试调用 */
  public verifiedBundle(session?: PageSession): boolean {
    return this.localization.verifiedBundle(session);
  }

  /** @internal 兼容测试调用 */
  public shouldUseFullTranslation(session?: PageSession): boolean {
    return this.localization.shouldUseFullTranslation(session);
  }

  /** @internal 兼容测试调用 */
  public refreshRegistration(session: PageSession): Promise<void> {
    return this.sessions.refreshRegistration(session);
  }

  /** @internal 兼容测试调用 */
  public async inspectBundleInBackground(origin: string, appVersion: string, initialSource?: string): Promise<void> {
    return this.localization.inspectBundleInBackground(origin, appVersion, initialSource);
  }

  private async probeSessionUpstreamLocale(session: PageSession): Promise<void> {
    if (session.detaching || this.sessions.stopped) return;
    const ctxId = session.contextId;
    if (!isValidExecutionContextId(ctxId)) return;
    try {
      const raw = await this.sessions.evaluateInIsolatedWorld(
        session,
        ctxId,
        session.navigationGeneration ?? 0,
        "(() => { try { const l = document.documentElement?.getAttribute?.('lang'); return typeof l === 'string' ? l.trim() : ''; } catch { return ''; } })()"
      );
      const normalized = normalizeUpstreamLocaleTag(raw);
      if (normalized) {
        session.upstreamLocale = normalized;
      } else if (typeof raw === 'string' && raw.trim() === '') {
        session.upstreamLocale = null;
      }
    } catch {}
  }

  private async ensureContextAndProbeUpstreamLocale(session: PageSession, frameId: string): Promise<string | null> {
    if (!isValidExecutionContextId(session.contextId)) {
      const created = await this.sessions.ensureIsolatedContext(session, frameId);
      if (!created) return session.upstreamLocale ?? null;
    }
    await this.probeSessionUpstreamLocale(session);
    return session.upstreamLocale ?? null;
  }

  /** @internal 四态页面引导入口（兼容测试直接调用） */
  public queueBootstrap(session: PageSession, reportUnhandledError = true): Promise<void> {
    if (session.detaching) return Promise.resolve();
    session.updateChain = session.updateChain
      .catch(() => {})
      .then(async () => {
        if (this.sessions.stopped || session.detaching || this.sessions.pages.get(session.targetId) !== session) return;
        const tree = await session.cdp.send('Page.getFrameTree');
        const frame = tree.frameTree.frame;
        if (!allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) return;
        const isRemote = session.sourceKind === 'remote';
        if (this.observeOnly) {
          if (!this.options.fixture && this.sessions.endpoint && !isRemote) {
            const activeApp = this.sessions.activeAppPath();
            if (!(await this.sessions.checkPageService(frame.url, activeApp))) {
              throw new Error(this.t('controller.err.page_unverified'));
            }
          }
          session.url = frame.url;
          if (!isValidExecutionContextId(session.contextId)) {
            const created = await this.sessions.ensureIsolatedContext(session, frame.id);
            if (!created) {
              if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
              return;
            }
          }
          await this.sessions.installObserveFocusListener(session);
          await this.probeSessionUpstreamLocale(session);
          session.upstreamNativeLocalized = false;
          session.languageMode = 'en';
          return;
        }
        if (this.hudOnly) {
          await this.hud.bootstrapHudOnlySession(session, frame);
          await this.probeSessionUpstreamLocale(session);
          session.upstreamNativeLocalized = false;
          return;
        }
        // D10-2: 当宿主 Antigravity 已启用官方原生中文（<html lang="zh-*">）且本应用处于中文汉化态时，
        // 自动退让为纯 HUD 零词典通道（跳过 /main.js 提取与 DOM 翻译），切回英文后自动恢复汉化。
        const prevUpstreamLocale = session.upstreamLocale;
        const prevUpstreamNative = session.upstreamNativeLocalized === true;
        if (!this.paused && this.locale === 'zh-Hans') {
          const detectedUpstream = await this.ensureContextAndProbeUpstreamLocale(session, frame.id);
          const wasUpstreamNativeLocalized = session.upstreamNativeLocalized === true;
          if (isUpstreamNativeChinese(detectedUpstream)) {
            session.upstreamNativeLocalized = true;
            session.languageMode = 'en';
            if (isValidExecutionContextId(session.contextId)) {
              const cleanupExpr = this.hudEnabled
                ? '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.({keepHud:true}))'
                : '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())';
              await this.sessions.evaluateInIsolatedWorld(
                session,
                session.contextId,
                session.navigationGeneration ?? 0,
                cleanupExpr
              ).catch(() => {});
            }
            await this.sessions.applyDocumentRegistration(session).catch(() => {});
            if (this.hudEnabled) {
              await this.hud.bootstrapHudOnlySession(session, frame);
            } else {
              await this.sessions.installObserveFocusListener(session);
            }
            if (!prevUpstreamNative || session.upstreamLocale !== prevUpstreamLocale) {
              this.publish();
            }
            return;
          }
          session.upstreamNativeLocalized = false;
          if (wasUpstreamNativeLocalized) {
            await this.sessions.applyDocumentRegistration(session).catch(() => {});
          }
        }
        try {
          let ready: { contextId: number; navGeneration: number } | undefined;
          let localizationError: unknown = null;
          try {
            ready = await this.localization.bootstrapSession(session, frame);
          } catch (locErr) {
            if (locErr instanceof StaleExecutionContextError) {
              throw locErr;
            }
            localizationError = locErr;
          }
          // D10-1: 汉化引擎引导失败（例如上游改版致 /main.js 404 或 DOM 契约失效）时硬隔离故障边界，
          // 确保独立 HUD 仍可零中断挂载运行；若此时晚水合出官方原生中文，按官中退让收口避免误报汉化错误。
          if (localizationError !== null) {
            if (this.hudEnabled) {
              try {
                await this.hud.bootstrapHudOnlySession(session, frame);
                await this.probeSessionUpstreamLocale(session);
              } catch {}
            } else {
              try {
                await this.ensureContextAndProbeUpstreamLocale(session, frame.id);
              } catch {}
            }
            if (!this.paused && this.locale === 'zh-Hans' && isUpstreamNativeChinese(session.upstreamLocale)) {
              session.upstreamNativeLocalized = true;
              session.languageMode = 'en';
              if (!this.hudEnabled && isValidExecutionContextId(session.contextId)) {
                await this.sessions.evaluateInIsolatedWorld(
                  session,
                  session.contextId,
                  session.navigationGeneration ?? 0,
                  '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())'
                ).catch(() => {});
              }
              await this.sessions.applyDocumentRegistration(session).catch(() => {});
              if (!this.hudEnabled) {
                await this.sessions.installObserveFocusListener(session).catch(() => {});
              }
              this.publish();
              return;
            }
            throw localizationError;
          }
          if (!ready) {
            if (!session.detaching && !this.sessions.stopped && !this.dormant) this.sessions.scheduleSync(300);
            return;
          }
          await this.probeSessionUpstreamLocale(session);
          // 客户端水合滞后场景：若注入后才探测到官方原生中文，立即执行退让清理避免官中与汉化双写
          if (!this.paused && this.locale === 'zh-Hans' && isUpstreamNativeChinese(session.upstreamLocale)) {
            session.upstreamNativeLocalized = true;
            session.languageMode = 'en';
            const cleanupExpr = this.hudEnabled
              ? '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.({keepHud:true}))'
              : '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())';
            await this.sessions.evaluateInIsolatedWorld(
              session,
              ready.contextId,
              ready.navGeneration,
              cleanupExpr
            ).catch(() => {});
            await this.sessions.applyDocumentRegistration(session).catch(() => {});
            if (this.hudEnabled) {
              await this.hud.bootstrapHudOnlySession(session, frame);
            } else {
              await this.sessions.installObserveFocusListener(session);
            }
            this.publish();
            return;
          }
          const effectiveHudLocale = !this.paused && session.languageMode === 'en' ? 'en' : this.effectiveHudLocale();
          if (this.hudEnabled) {
            await this.hud.attachBridge(session);
            await this.hud.ensureMounted(session, ready.contextId, ready.navGeneration, {
              locale: effectiveHudLocale,
              standalone: false,
              swallowNonStaleError: true,
            });
          } else {
            await this.hud.disableSessionHud(session, ready.contextId, ready.navGeneration);
          }
          if (prevUpstreamNative !== (session.upstreamNativeLocalized === true) || prevUpstreamLocale !== session.upstreamLocale) {
            this.publish();
          }
        } catch (err) {
          if (err instanceof StaleExecutionContextError) {
            if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
            return;
          }
          throw err;
        }
      });
    if (reportUnhandledError) {
      session.updateChain.catch(() => {
        if (!this.status.errors.includes(this.t('controller.err.window_connect_failed'))) {
          this.status.errors.push(this.t('controller.err.window_connect_failed'));
        }
        this.publish();
      });
    }
    return session.updateChain;
  }

  private async transitionActiveSessionsToObserveOnly(): Promise<void> {
    await this.sessions.waitForSyncIdle();
    this.hud.clearActivePanes();
    for (const [id, session] of [...this.sessions.pages.entries()]) {
      if (session.detaching) continue;
      try {
        await session.updateChain.catch(() => {});
        this.hud.detachTarget(id);
        if (session.registration) {
          await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration }).catch(() => {});
          session.registration = undefined;
          session.registeredVerifiedBundle = undefined;
          session.registeredFullTranslation = undefined;
        }
        const observeCtxId = session.contextId;
        const observeNavGen = session.navigationGeneration ?? 0;
        if (isValidExecutionContextId(observeCtxId)) {
          await this.sessions
            .evaluateInIsolatedWorld(
              session,
              observeCtxId,
              observeNavGen,
              '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())'
            )
            .catch(() => {});
          await this.sessions.installObserveFocusListener(session);
        }
        session.languageMode = 'en';
        session.upstreamNativeLocalized = false;
        session.bootedConservative = undefined;
      } catch {
        this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
        await this.sessions.detach(session);
        this.sessions.pages.delete(id);
      }
    }
  }

  /** @internal 兼容测试调用 */
  public disconnectPages(): Promise<void> {
    return this.sessions.disconnectPages();
  }

  /** @internal 兼容测试调用 */
  public async transitionActiveSessionsToHudOnly(): Promise<void> {
    await this.sessions.waitForSyncIdle();
    if (!this.hudEnabled) {
      await this.transitionActiveSessionsToObserveOnly();
      return;
    }
    const hudLocale = this.effectiveHudLocale();
    for (const [id, session] of [...this.sessions.pages.entries()]) {
      if (session.detaching) continue;
      let shouldDetach = false;
      try {
        const hudTransitionTask = session.updateChain.catch(() => {}).then(async () => {
            if (session.detaching || this.sessions.stopped || this.sessions.pages.get(id) !== session) return;
            const tree = await session.cdp.send('Page.getFrameTree');
            const frame = tree.frameTree.frame;
            if (!allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) {
              shouldDetach = true;
              return;
            }
            session.url = frame.url;
            await this.hud.attachBridge(session);
            await this.sessions.applyDocumentRegistration(session);
            let navGeneration = session.navigationGeneration ?? 0;
            if (!isValidExecutionContextId(session.contextId)) {
              const created = await this.sessions.ensureIsolatedContext(session, frame.id);
              if (!created) {
                if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
                return;
              }
              navGeneration = created.navGeneration;
            }
            const hudContextId = session.contextId;
            navGeneration = session.navigationGeneration ?? 0;
            if (!isValidExecutionContextId(hudContextId)) {
              if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
              return;
            }
            try {
              await this.sessions.evaluateInIsolatedWorld(
                session,
                hudContextId,
                navGeneration,
                '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.({keepHud:true}))'
              );
              await this.hud.ensureMounted(session, hudContextId, navGeneration, {
                locale: hudLocale,
                standalone: true,
              });
              session.languageMode = 'en';
              session.upstreamNativeLocalized = false;
              session.bootedConservative = undefined;
            } catch (err) {
              if (err instanceof StaleExecutionContextError) {
                if (!session.detaching && !this.sessions.stopped) this.sessions.scheduleSync(300);
                return;
              }
              throw err;
            }
          });
        session.updateChain = hudTransitionTask;
        await hudTransitionTask;
        if (shouldDetach) {
          this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
          await this.sessions.detach(session);
          this.sessions.pages.delete(id);
        }
      } catch {
        this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
        await this.sessions.detach(session);
        this.sessions.pages.delete(id);
      }
    }
  }

  public pause(): Promise<void> {
    return this.enqueueControl(async () => {
      const prevHudLocale = this.effectiveHudLocale();
      this.paused = true;
      this.status.errors = [];
      this.clearBootCaches();
      await this.transitionActiveSessionsToHudOnly();
      await this.resumeHudOnly();
      if (this.hudEnabled) {
        if (this.effectiveHudLocale() !== prevHudLocale) {
          await this.hud.refreshAllForLocaleChange();
        }
        if (!this.sessions.browser && this.status.mode === 'debug-port-missing') {
          this.publish('debug-port-missing', this.t('status.debug_port_missing'));
          return;
        }
      }
      this.publish('paused', this.status.errors.length ? this.t('status.pausedWithErrors') : this.t('status.paused'));
    });
  }

  private async resumeHudOnly(): Promise<void> {
    if (this.sessions.browser) await this.sessions.sync();
    else await this.sessions.tryConnect();
  }

  private async resumeInternal(): Promise<void> {
    const prevHudLocale = this.effectiveHudLocale();
    if (this.locale === 'en') {
      this.locale = 'zh-Hans';
      this.configuredLanguage = 'zh-Hans';
      this.hasTargetDictionary = true;
    }
    const wasPaused = this.paused;
    this.paused = false;
    this.sessions.resetRetryState();
    this.clearBootCaches();
    if (wasPaused && this.sessions.pages.size) {
      for (const [id, session] of [...this.sessions.pages.entries()]) {
        if (session.detaching) continue;
        session.languageMode = undefined;
        try {
          const resumePrepTask = session.updateChain
            .catch(() => {})
            .then(async () => {
              if (session.detaching || this.sessions.stopped || this.sessions.pages.get(id) !== session) return;
              if (this.hudEnabled) {
                await this.hud.attachBridge(session);
              }
              const resumeCtxId = session.contextId;
              const resumeNavGen = session.navigationGeneration ?? 0;
              if (isValidExecutionContextId(resumeCtxId)) {
                await this.sessions
                  .evaluateInIsolatedWorld(
                    session,
                    resumeCtxId,
                    resumeNavGen,
                    this.hudEnabled
                      ? '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.({keepHud:true}))'
                      : '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel?.(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())'
                  )
                  .catch(err => {
                    if (!(err instanceof StaleExecutionContextError)) throw err;
                  });
              }
              await this.sessions.applyDocumentRegistration(session);
            });
          session.updateChain = resumePrepTask;
          await resumePrepTask;
          await this.queueBootstrap(session, false);
        } catch {
          this.sessions.remoteRegistry.markRemoteSessionDisconnected(session);
          await this.sessions.detach(session);
          this.sessions.pages.delete(id);
        }
      }
    }
    try {
      if (this.sessions.browser) await this.sessions.sync();
      else {
        this.sessions.clearReconnectionTimer();
        await this.sessions.tryConnect();
      }
    } catch {
      this.sessions.closeBrowser();
      this.sessions.clearReconnectionTimer();
      await this.sessions.tryConnect();
    }
    if (this.hudEnabled && this.effectiveHudLocale() !== prevHudLocale) {
      await this.hud.refreshAllForLocaleChange();
    }
  }

  public resume(): Promise<void> {
    return this.enqueueControl(() => this.resumeInternal());
  }

  public setLocale(
    nextLocale: string,
    configuredLanguage?: string,
    options?: { dictionary?: Dictionary; hasTargetDictionary?: boolean; translationEnabled?: boolean }
  ): Promise<void> {
    return this.enqueueControl(async () => {
      const resolved = normalizeLocale(nextLocale) ?? 'en';
      const previousLocale = this.locale;
      const previousPaused = this.paused;
      this.locale = resolved;
      this.configuredLanguage = configuredLanguage ?? resolved;
      this.hasTargetDictionary = options?.hasTargetDictionary ?? resolved !== 'en';
      this.status.errors = [];
      if (options?.dictionary) {
        this.options.dictionary = options.dictionary;
        this.status.dictionaryVersion = options.dictionary.version;
        this.status.entries = Object.keys(options.dictionary.entries).length;
      }
      if (previousLocale !== resolved) {
        for (const s of this.sessions.pages.values()) s.languageMode = undefined;
      }
      this.clearBootCaches();
      const shouldTranslateDom = (options?.translationEnabled ?? true) && resolved !== 'en' && this.hasTargetDictionary;
      if (!shouldTranslateDom) {
        this.paused = true;
        if (!previousPaused || previousLocale !== resolved) {
          await this.transitionActiveSessionsToHudOnly();
          await this.resumeHudOnly();
          if (this.hudEnabled) {
            await this.hud.refreshAllForLocaleChange();
          }
        }
        if (this.hudEnabled && !this.sessions.browser && this.status.mode === 'debug-port-missing') {
          this.publish('debug-port-missing', this.t('status.debug_port_missing'));
          return;
        }
        const message = this.status.errors.length ? this.t('status.pausedWithErrors') : this.t('status.paused');
        this.publish('paused', message);
        return;
      }
      if (previousPaused) {
        await this.resumeInternal();
        if (this.hudEnabled) {
          await this.hud.refreshAllForLocaleChange();
        }
        return;
      }
      if (options?.dictionary) {
        await this.localization.applyDictionary(options.dictionary);
      }
      const effectiveHudLocale = this.effectiveHudLocale();
      await Promise.allSettled(
        [...this.sessions.pages.values()].map(async session => {
          await this.sessions.refreshRegistration(session);
          const ctxId = session.contextId;
          const navGen = session.navigationGeneration ?? 0;
          if (isValidExecutionContextId(ctxId) && !session.detaching) {
            await this.sessions.evaluateInIsolatedWorld(
              session,
              ctxId,
              navGen,
              `globalThis.__GRAVITYBOX_HUD_V1__?.setLanguage?.(${JSON.stringify(effectiveHudLocale)})`
            );
          }
        })
      );
      if (this.hudEnabled) {
        await this.hud.refreshAllForLocaleChange();
      }
      if (!this.sessions.browser && this.status.mode === 'debug-port-missing') {
        this.publish('debug-port-missing', this.t('status.debug_port_missing'));
        return;
      }
      this.publish();
    });
  }

  public setPrivacyMaskAccounts(masked: boolean): Promise<void> {
    return this.enqueueControl(async () => {
      this.options.privacyMaskAccounts = Boolean(masked);
      await this.hud.setPrivacyMaskAccounts(Boolean(masked));
    });
  }

  public configureHud(enabled: boolean): Promise<void> {
    return this.enqueueControl(async () => {
      this.hudEnabled = enabled;
      this.options.hudEnabled = enabled;
      this.clearBootCaches();
      if (this.paused) {
        if (enabled) {
          await this.transitionActiveSessionsToHudOnly();
          await this.resumeHudOnly();
          await this.hud.refreshAllForLocaleChange();
          this.publish();
          return;
        }
        await this.transitionActiveSessionsToObserveOnly();
        await this.resumeHudOnly();
        this.publish('paused', this.t('status.paused_keep'));
        return;
      }
      if (!enabled) {
        this.hud.clearActivePanes();
      }
      const effectiveHudLocale = this.effectiveHudLocale();
      await Promise.allSettled(
        [...this.sessions.pages.values()].map(async session => {
          await this.sessions.refreshRegistration(session);
          const ctxId = session.contextId;
          const navGen = session.navigationGeneration ?? 0;
          if (isValidExecutionContextId(ctxId) && !session.detaching) {
            if (enabled) {
              const isNativeUpstreamStandalone = session.upstreamNativeLocalized === true;
              await this.hud.attachBridge(session);
              await this.hud.ensureMounted(session, ctxId, navGen, {
                locale: effectiveHudLocale,
                standalone: isNativeUpstreamStandalone,
                syncEngineBootFlag: !isNativeUpstreamStandalone,
              });
            } else {
              await this.hud.disableSessionHud(session, ctxId, navGen, {
                syncEngineBootFlag: session.upstreamNativeLocalized !== true,
                detachBridge: true,
              });
              if (session.upstreamNativeLocalized === true) {
                await this.sessions.installObserveFocusListener(session).catch(() => {});
              }
            }
          }
        })
      );
      this.publish();
    });
  }

  // --- Localization delegations ---
  public update(dictionary: Dictionary): Promise<void> {
    return this.enqueueControl(() => this.localization.applyDictionary(dictionary));
  }
  public refreshBundleVerification(): Promise<void> {
    return this.enqueueControl(() => this.localization.refreshBundleVerification());
  }
  public dictionaryError(message?: string): void {
    this.status.dictionaryError = message;
    this.publish();
  }
  /** @internal Fixture-only shortcut toggle; no-op in production. */
  public configureShortcut(enabled: boolean): Promise<void> {
    return this.enqueueControl(() => this.localization.configureShortcut(enabled));
  }
  public toggleLanguage(mode?: 'zh' | 'en'): Promise<void> {
    return this.enqueueControl(() => this.localization.toggleLanguage(mode));
  }
  public coverageReport(): Promise<CoverageReport | undefined> {
    return this.localization.coverageReport();
  }
  public coverageEditable(entry: CoverageReport['entries'][number]): boolean {
    return this.localization.coverageEditable(entry);
  }
  public prepareCoverageEdit(key: unknown) {
    return this.localization.prepareCoverageEdit(key);
  }
  public prepareDeepScan() {
    return this.localization.prepareDeepScan();
  }
  public metadataScan(signal: AbortSignal, nativeInput?: unknown, onCommit?: () => void) {
    return this.localization.metadataScan(signal, nativeInput, onCommit);
  }

  // --- Remote SSH registry delegations ---
  public getEnvironmentWindowCounts(): Map<string, number> {
    return this.sessions.remoteRegistry.getEnvironmentWindowCounts();
  }
  public getLocalWindowsCount(): number {
    return this.sessions.remoteRegistry.getLocalWindowsCount();
  }
  public getLocalFocusedAt(): number {
    return this.sessions.remoteRegistry.getLocalFocusedAt();
  }
  public getRemoteObservedVersion(): number {
    return this.sessions.remoteRegistry.getRemoteObservedVersion();
  }
  public getActiveSshWindowsSummary(): { count: number; hosts: string[] } {
    return this.sessions.remoteRegistry.getActiveSshWindowsSummary();
  }
  public getFocusedEnvironmentId(): string {
    return this.sessions.remoteRegistry.getFocusedEnvironmentId();
  }
  public getFocusedContextKey(): string {
    return this.sessions.remoteRegistry.getFocusedContextKey();
  }
  public getRemoteSessionsSnapshot(nowMs = Date.now()): RemoteSessionState[] {
    return this.sessions.remoteRegistry.getRemoteSessionsSnapshot(nowMs);
  }
  public getConnectedRemoteRpcTargets(): ConnectedRemoteRpcTarget[] {
    return this.sessions.remoteRegistry.getConnectedRemoteRpcTargets();
  }
  public applyObservedRemoteIdentity(params: {
    environmentId: string;
    remoteKey?: string;
    live: LiveLanguageServerStatus;
    observedAtMs?: number;
    quotaIncluded?: boolean;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => any;
  }): boolean {
    return this.sessions.remoteRegistry.applyObservedRemoteIdentity(params);
  }
  public probeRemoteSessions(options?: {
    force?: boolean;
    onlyUnobserved?: boolean;
    includeQuota?: boolean;
    cacheTtlMs?: number;
    remoteKey?: string;
    environmentId?: string;
    nowMs?: number;
    matchAccountId?: (email: string) => string | null;
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => any;
    shouldContinue?: () => boolean;
  }): Promise<RemoteSessionState[]> {
    return this.sessions.remoteRegistry.probeRemoteSessions(options);
  }

  // --- Preflight & HUD delegations ---
  public hasRunningAgentTask(): Promise<{ busy: boolean; checked?: boolean; reason?: string }> {
    return this.preflightProbe.hasRunningAgentTask();
  }
  public maintenancePreflight() {
    return this.preflightProbe.maintenancePreflight();
  }
  public refreshHudForPricingChange(): Promise<void> {
    return this.hud.refreshAllForPricingChange();
  }

  public snapshot(): AssistantStatus {
    this.status.rssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
    this.status.updatedAt = new Date().toISOString();
    const sshSummary = this.getActiveSshWindowsSummary();
    this.status.sshWindows = sshSummary.count;
    this.status.sshWindowsCount = sshSummary.count;
    this.status.activeSshHosts = sshSummary.hosts;
    this.status.focusedContextKey = this.getFocusedContextKey();
    this.status.remoteObservedVersion = this.getRemoteObservedVersion();
    return { ...this.status, errors: [...this.status.errors], activeSshHosts: [...sshSummary.hosts] };
  }

  public async stop(): Promise<void> {
    this.sessions.stopped = true;
    this.sessions.disposeTimers();
    this.hud.dispose();
    await this.controlChain.catch(() => {});
    await this.sessions.quiescePages();
    this.sessions.closeBrowser();
    this.publish('stopped', this.status.errors.length ? this.t('status.stopped_with_errors') : this.t('status.stopped'));
  }
}
