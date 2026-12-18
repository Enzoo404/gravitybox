import { watch, type FSWatcher } from 'node:fs';
import { CDP, assertLoopback, isStaleCdpContextError, isValidExecutionContextId } from '../cdp.js';
import {
  discover,
  inspectBundle,
  inspectPageService,
  isApplicationRunning,
  type Endpoint,
  type PageServiceKind,
} from '../discovery.js';
import type { RemoteWindowVerification } from '../ssh-context.js';
import { RemoteSessionRegistry } from './remote-session-registry.js';
import {
  WORLD,
  StaleExecutionContextError,
  type AssistantStatus,
  type PageSession,
  type TranslateFn,
} from './types.js';
import { syncBrowserTargets } from './cdp-target-sync.js';
import { reverifyRemoteOriginChange, type CdpRemoteVerifyHost } from './cdp-remote-verify.js';

export interface CdpSessionManagerDeps {
  appPath: string;
  profile: string;
  fixture?: { port: number; origin: string };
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
  verifyRemoteBundle?: (cdp: Pick<CDP, 'evaluate'>, contextId: number, appVersion: string) => Promise<boolean>;
  getStatus: () => AssistantStatus;
  isObserveOnly: () => boolean;
  isDormant: () => boolean;
  isHudEnabled: () => boolean;
  getBootScript: (url: string, session?: PageSession) => string;
  getRegistrationMeta: (session: PageSession) => { verifiedBundle: boolean; fullTranslation: boolean };
  onEndpointConnected: (endpoint: Endpoint) => Promise<void>;
  onTargetAttached: (session: PageSession) => Promise<void>;
  onTargetDetached: (targetId: string) => void;
  onTargetContextCleared: (targetId: string) => void;
  onTargetOriginChanged: (targetId: string, origin: string) => void;
  onLanguageChanged: (session: PageSession, mode: string) => void;
  onHudBridgeBinding: (targetId: string, payload: string) => void;
  onQueueBootstrap: (session: PageSession, reportUnhandledError?: boolean) => Promise<void>;
  onSyncCompleted: () => void;
  publish: (mode?: string, message?: string) => void;
  t: TranslateFn;
}

export class CdpSessionManager {
  public endpoint?: Endpoint;
  public browser?: CDP;
  public readonly pages = new Map<string, PageSession>();
  public readonly remoteRegistry: RemoteSessionRegistry;
  public stopped = false;

  private reconnection?: NodeJS.Timeout;
  private targetTimer?: NodeJS.Timeout;
  private focusPublishTimer?: NodeJS.Timeout;
  private lastPublishedFocusKey = '';
  private lastFocusPublishAt = 0;
  public reconnectionDelay = 1000;
  private syncing = false;
  private syncAgain = false;
  private profileWatchers: FSWatcher[] = [];
  private connecting?: Promise<void>;
  private syncWaiters: (() => void)[] = [];
  public readonly unverifiedLocalRetries = new Map<string, number>();
  public readonly pendingRemoteTargets = new Map<string, { url: string; tries: number; exhausted: boolean }>();
  private localBrowserContextIds = new Set<string>();

  constructor(private readonly deps: CdpSessionManagerDeps) {
    this.remoteRegistry = new RemoteSessionRegistry(() => this.pages);
  }

  public activeAppPath(): string {
    return this.endpoint?.appPath ?? this.deps.appPath;
  }

  public checkAppRunning(): Promise<boolean> {
    return this.deps.isAppRunning ? this.deps.isAppRunning() : isApplicationRunning(this.activeAppPath());
  }

  public discoverEndpoint(appPath = this.deps.appPath, profile = this.deps.profile): Promise<Endpoint | undefined> {
    return this.deps.discoverEndpoint ? this.deps.discoverEndpoint(appPath, profile) : discover(appPath, profile);
  }

  public inspectAppBundle(appPath: string): Promise<{ version: string; legacyPatch: boolean }> {
    return this.deps.inspectAppBundle ? this.deps.inspectAppBundle(appPath) : inspectBundle(appPath);
  }

  public async checkPageService(url: string, appPath: string): Promise<boolean> {
    return (await this.inspectPageState(url, appPath)) === 'local';
  }

  public async inspectPageState(url: string, appPath: string): Promise<PageServiceKind> {
    if (this.deps.inspectPage) {
      return this.deps.inspectPage(url, appPath);
    }
    if (this.deps.verifyPage) {
      return (await this.deps.verifyPage(url, appPath)) ? 'local' : 'unlisted';
    }
    return inspectPageService(url, appPath);
  }

  public closeProfileWatchers(): void {
    for (const w of this.profileWatchers.splice(0)) {
      try {
        w.close();
      } catch {}
    }
  }

  public watchProfiles(): void {
    this.closeProfileWatchers();
    if (this.deps.fixture) return;
    for (const profileDir of [this.deps.profile]) {
      try {
        const watcher = watch(profileDir, (_event, name) => {
          if (String(name) === 'DevToolsActivePort' && !this.stopped) {
            clearTimeout(this.reconnection);
            this.reconnectionDelay = 1000;
            this.unverifiedLocalRetries.clear();
            void this.tryConnect().catch(() => this.retry());
          }
        });
        watcher.on('error', () => {
          try {
            watcher.close();
          } catch {}
        });
        watcher.unref?.();
        this.profileWatchers.push(watcher);
      } catch {
        /* A missing profile uses bounded discovery retries. */
      }
    }
  }

  public scheduleFocusPublish(forceImmediate = false): void {
    if (this.stopped) return;
    const nextFocusKey = `${this.remoteRegistry.getFocusedEnvironmentId()}|${this.remoteRegistry.getFocusedContextKey()}`;
    const focusChanged = nextFocusKey !== this.lastPublishedFocusKey;
    const now = Date.now();
    if (forceImmediate || focusChanged || now - this.lastFocusPublishAt >= 200) {
      if (this.focusPublishTimer) {
        clearTimeout(this.focusPublishTimer);
        this.focusPublishTimer = undefined;
      }
      this.lastPublishedFocusKey = nextFocusKey;
      this.lastFocusPublishAt = now;
      this.deps.publish();
      return;
    }
    if (!this.focusPublishTimer) {
      this.focusPublishTimer = setTimeout(() => {
        this.focusPublishTimer = undefined;
        if (this.stopped) return;
        this.lastPublishedFocusKey = `${this.remoteRegistry.getFocusedEnvironmentId()}|${this.remoteRegistry.getFocusedContextKey()}`;
        this.lastFocusPublishAt = Date.now();
        this.deps.publish();
      }, 150);
      this.focusPublishTimer.unref?.();
    }
  }

  public resetRetryState(): void {
    this.reconnectionDelay = 1000;
    this.unverifiedLocalRetries.clear();
    this.pendingRemoteTargets.clear();
  }

  public clearReconnectionTimer(): void {
    clearTimeout(this.reconnection);
  }

  public closeBrowser(): void {
    this.browser?.close();
    this.browser = undefined;
  }

  public disposeTimers(): void {
    this.closeProfileWatchers();
    clearTimeout(this.reconnection);
    clearTimeout(this.targetTimer);
    clearTimeout(this.focusPublishTimer);
  }

  public tryConnect(): Promise<void> {
    if (this.connecting) return this.connecting;
    const attempt = this.connectOnce();
    this.connecting = attempt;
    return attempt.finally(() => {
      this.connecting = undefined;
    });
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.browser) {
        await this.sync();
        return;
      }
      if (this.deps.fixture) {
        const port = this.deps.fixture.port;
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
        const version = (await response.json()) as { webSocketDebuggerUrl: string };
        const url = assertLoopback(version.webSocketDebuggerUrl);
        if (Number(url.port) !== port) throw new Error(this.deps.t('controller.err.fixture_port_mismatch'));
        this.endpoint = { port, browserURL: url.href, pid: 0, appVersion: 'fixture', legacyPatch: false };
      } else {
        this.endpoint = await this.discoverEndpoint(this.deps.appPath, this.deps.profile);
      }
      if (this.stopped) return;
      const status = this.deps.getStatus();
      if (!this.endpoint) {
        if (!this.deps.fixture && (await this.checkAppRunning())) {
          if (this.stopped) return;
          const inspected = await this.inspectAppBundle(this.activeAppPath()).catch(() => undefined);
          if (this.stopped) return;
          if (inspected?.version) status.appVersion = inspected.version;
          if (this.deps.isObserveOnly()) {
            this.deps.publish('paused', this.deps.t('status.paused_keep'));
            this.retry(60_000);
          } else {
            this.deps.publish('debug-port-missing', this.deps.t('status.debug_port_missing'));
            // 指数退避（1s → 2s → 4s → ... → 30s），同时 DevToolsActivePort FSWatcher 仍可毫秒级即时唤醒
            this.retry();
          }
          return;
        }
        if (this.deps.isObserveOnly()) {
          this.deps.publish('paused', this.deps.t('status.paused_keep'));
        } else {
          this.deps.publish('waiting', this.deps.t('status.waiting_app'));
        }
        this.retry();
        return;
      }
      status.appVersion = this.endpoint.appVersion;
      if (this.endpoint.legacyPatch) {
        this.deps.publish('legacy-blocked', this.deps.t('status.legacy_blocked'));
        this.retry(30000);
        return;
      }
      await this.deps.onEndpointConnected(this.endpoint);
      const browser = (this.browser = new CDP(this.endpoint.browserURL));
      await browser.connect();
      if (this.stopped) {
        browser.close();
        this.browser = undefined;
        return;
      }
      browser.on('Target.targetCreated', (params?: { targetInfo?: { type?: string } }) => {
        if (params?.targetInfo?.type && params.targetInfo.type !== 'page') return;
        this.scheduleSync();
      });
      browser.on('Target.targetInfoChanged', (params?: { targetInfo?: { targetId?: string; type?: string; url?: string } }) => {
        const info = params?.targetInfo;
        if (info?.type && info.type !== 'page') return;
        if (info?.targetId && typeof info.url === 'string') {
          const existing = this.pages.get(info.targetId);
          // 仅标题变化（如流式标题刷新）但 URL 未变时跳过重型 /json/list + Target.getTargets 同步
          if (existing && existing.url === info.url) return;
        }
        this.scheduleSync();
      });
      browser.on('Target.targetDestroyed', (params?: { targetId?: string }) => {
        if (params?.targetId && !this.pages.has(params.targetId) && !this.pendingRemoteTargets.has(params.targetId)) return;
        this.scheduleSync();
      });
      browser.on('disconnected', () => {
        if (this.browser !== browser) return;
        void this.disconnectPages();
        this.browser = undefined;
        this.pendingRemoteTargets.clear();
        this.unverifiedLocalRetries.clear();
        this.localBrowserContextIds.clear();
        if (!this.stopped) {
          this.reconnectionDelay = 1000;
          this.deps.publish('waiting', this.deps.t('status.reconnecting'));
          this.retry();
        }
      });
      await browser.send('Target.setDiscoverTargets', { discover: true });
      this.reconnectionDelay = 1000;
      this.unverifiedLocalRetries.clear();
      await this.sync();
    } catch (error) {
      this.browser?.close();
      this.browser = undefined;
      this.deps.publish('error', (error as Error).message);
      this.retry();
    }
  }

  public retry(delay?: number): void {
    clearTimeout(this.reconnection);
    if (this.stopped) return;
    /* 显式传入延迟时（例如"版本未适配，30 秒后再试"）不要再去倍增基数，
       否则会把共享的 reconnectionDelay 顶到上限，污染断线重连路径。 */
    const wait = delay ?? this.reconnectionDelay;
    this.reconnection = setTimeout(() => {
      void this.tryConnect();
    }, wait);
    this.reconnection.unref?.();
    if (delay === undefined) this.reconnectionDelay = Math.min(30000, this.reconnectionDelay * 2);
  }

  public scheduleSync(delayMs = 100): void {
    if (this.stopped) return;
    clearTimeout(this.targetTimer);
    this.targetTimer = setTimeout(
      () => void this.sync().catch(() => this.deps.publish('error', this.deps.t('status.probe_failed'))),
      delayMs
    );
    this.targetTimer.unref?.();
  }

  private createRemoteVerifyHost(): CdpRemoteVerifyHost {
    const manager = this;
    return {
      get endpoint() {
        return manager.endpoint;
      },
      get stopped() {
        return manager.stopped;
      },
      pages: this.pages,
      remoteRegistry: this.remoteRegistry,
      localBrowserContextIds: this.localBrowserContextIds,
      fixtureOrigin: this.deps.fixture?.origin,
      hasFixture: Boolean(this.deps.fixture),
      verifyRemoteWindow: this.deps.verifyRemoteWindow,
      verifyRemoteBundle: this.deps.verifyRemoteBundle,
      isObserveOnly: () => this.deps.isObserveOnly(),
      activeAppPath: () => this.activeAppPath(),
      inspectPageState: (url, appPath) => this.inspectPageState(url, appPath),
      onTargetContextCleared: targetId => this.deps.onTargetContextCleared(targetId),
      onTargetOriginChanged: (targetId, origin) => this.deps.onTargetOriginChanged(targetId, origin),
      detach: session => this.detach(session),
      scheduleSync: delayMs => this.scheduleSync(delayMs),
      applyDocumentRegistration: session => this.applyDocumentRegistration(session),
    };
  }

  public reverifyRemoteOriginChange(session: PageSession, nextUrl: string): Promise<boolean> {
    return reverifyRemoteOriginChange(this.createRemoteVerifyHost(), session, nextUrl);
  }

  public async waitForSyncIdle(): Promise<void> {
    await this.connecting?.catch(() => {});
    if (this.syncing) await new Promise<void>(resolve => this.syncWaiters.push(resolve));
  }

  public async sync(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    if (!this.endpoint || !this.browser || this.stopped) return;
    this.syncing = true;
    const endpoint = this.endpoint;
    const browser = this.browser;
    const manager = this;
    try {
      await syncBrowserTargets({
        browser,
        endpoint,
        get stopped() {
          return manager.stopped;
        },
        pages: this.pages,
        remoteRegistry: this.remoteRegistry,
        localBrowserContextIds: this.localBrowserContextIds,
        unverifiedLocalRetries: this.unverifiedLocalRetries,
        pendingRemoteTargets: this.pendingRemoteTargets,
        fixtureOrigin: this.deps.fixture?.origin,
        hasFixture: Boolean(this.deps.fixture),
        verifyRemoteWindow: this.deps.verifyRemoteWindow,
        verifyRemoteBundle: this.deps.verifyRemoteBundle,
        isObserveOnly: () => this.deps.isObserveOnly(),
        isHudEnabled: () => this.deps.isHudEnabled(),
        activeAppPath: () => this.activeAppPath(),
        inspectPageState: (url, appPath) => this.inspectPageState(url, appPath),
        getStatus: () => this.deps.getStatus(),
        onTargetAttached: session => this.deps.onTargetAttached(session),
        onTargetDetached: targetId => this.deps.onTargetDetached(targetId),
        onTargetContextCleared: targetId => this.deps.onTargetContextCleared(targetId),
        onTargetOriginChanged: (targetId, origin) => this.deps.onTargetOriginChanged(targetId, origin),
        onLanguageChanged: (session, mode) => this.deps.onLanguageChanged(session, mode),
        onHudBridgeBinding: (targetId, payload) => this.deps.onHudBridgeBinding(targetId, payload),
        onQueueBootstrap: (session, reportUnhandledError) => this.deps.onQueueBootstrap(session, reportUnhandledError),
        onSyncCompleted: () => this.deps.onSyncCompleted(),
        detach: session => this.detach(session),
        scheduleSync: delayMs => this.scheduleSync(delayMs),
        scheduleFocusPublish: forceImmediate => this.scheduleFocusPublish(forceImmediate),
        applyDocumentRegistration: session => this.applyDocumentRegistration(session),
        refreshRegistration: session => this.refreshRegistration(session),
        t: this.deps.t,
      });
    } finally {
      this.syncing = false;
      for (const resolve of this.syncWaiters.splice(0)) resolve();
      if (this.syncAgain) {
        this.syncAgain = false;
        this.scheduleSync();
      }
    }
  }

  public async invokeIsolatedEvaluate(cdp: CDP, expression: string, contextId: number): Promise<unknown> {
    if (!isValidExecutionContextId(contextId)) {
      throw new Error(this.deps.t('cdp.connection_closed'));
    }
    if (typeof (cdp as { evaluateIsolated?: unknown }).evaluateIsolated === 'function') {
      return cdp.evaluateIsolated(expression, contextId);
    }
    return cdp.evaluate(expression, contextId);
  }

  public async evaluateInIsolatedWorld(
    session: PageSession,
    contextId: number,
    generation: number,
    expression: string
  ): Promise<unknown> {
    if (
      this.stopped ||
      session.detaching ||
      !isValidExecutionContextId(contextId) ||
      session.contextId !== contextId ||
      (session.navigationGeneration ?? 0) !== generation
    ) {
      throw new StaleExecutionContextError();
    }
    let result: unknown;
    try {
      result = await this.invokeIsolatedEvaluate(session.cdp, expression, contextId);
    } catch (error) {
      if (isStaleCdpContextError(error)) {
        throw new StaleExecutionContextError();
      }
      throw error;
    }
    if (
      this.stopped ||
      session.detaching ||
      session.contextId !== contextId ||
      (session.navigationGeneration ?? 0) !== generation
    ) {
      throw new StaleExecutionContextError();
    }
    return result;
  }

  public async ensureIsolatedContext(
    session: PageSession,
    frameId: string
  ): Promise<{ contextId: number; navGeneration: number } | undefined> {
    const navGeneration = session.navigationGeneration ?? 0;
    let context: { executionContextId?: number };
    try {
      context = await session.cdp.send('Page.createIsolatedWorld', { frameId, worldName: WORLD });
    } catch (error) {
      if (isStaleCdpContextError(error)) {
        throw new StaleExecutionContextError();
      }
      throw error;
    }
    if ((session.navigationGeneration ?? 0) !== navGeneration || session.detaching || this.stopped) {
      return undefined;
    }
    if (!isValidExecutionContextId(context?.executionContextId)) {
      throw new Error(this.deps.t('cdp.connection_closed'));
    }
    session.contextId = context.executionContextId;
    return { contextId: context.executionContextId, navGeneration };
  }

  public async installObserveFocusListener(session: PageSession): Promise<void> {
    const contextId = session.contextId;
    const generation = session.navigationGeneration ?? 0;
    if (!isValidExecutionContextId(contextId) || session.detaching || this.stopped) return;
    await this.evaluateInIsolatedWorld(
      session,
      contextId,
      generation,
      `(() => {
        if (globalThis.__GRAVITYBOX_OBS_FOCUS__) return;
        globalThis.__GRAVITYBOX_OBS_FOCUS__ = true;
        const report = () => {
          try {
            if (typeof document !== 'undefined' && document.hidden) return;
            if (typeof globalThis.__gravityboxWindowFocus === 'function') {
              globalThis.__gravityboxWindowFocus(String(Date.now()));
            }
          } catch {}
        };
        const onVisibility = () => {
          if (typeof document === 'undefined' || !document.hidden) report();
        };
        if (typeof window !== 'undefined') window.addEventListener('focus', report, true);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility, true);
        globalThis.__GRAVITYBOX_OBS_FOCUS_DISPOSE__ = () => {
          try {
            if (typeof window !== 'undefined') window.removeEventListener('focus', report, true);
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility, true);
          } catch {}
          globalThis.__GRAVITYBOX_OBS_FOCUS__ = false;
          globalThis.__GRAVITYBOX_OBS_FOCUS_DISPOSE__ = undefined;
        };
      })()`
    ).catch(() => {});
  }

  public async applyDocumentRegistration(session: PageSession): Promise<void> {
    if (session.detaching || this.deps.isDormant() || this.stopped) return;
    if (session.registration) {
      await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration });
      session.registration = undefined;
    }
    if (session.detaching || this.deps.isDormant() || this.stopped) return;
    const bootSource = this.deps.getBootScript(session.url, session);
    if (!bootSource) {
      session.registeredVerifiedBundle = undefined;
      session.registeredFullTranslation = false;
      return;
    }
    const registered = await session.cdp.send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source: bootSource,
      worldName: WORLD,
    });
    if (session.detaching || this.deps.isDormant() || this.stopped) {
      await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registered.identifier });
      return;
    }
    session.registration = registered.identifier;
    const meta = this.deps.getRegistrationMeta(session);
    session.registeredVerifiedBundle = meta.verifiedBundle;
    session.registeredFullTranslation = meta.fullTranslation;
  }

  public refreshRegistration(session: PageSession): Promise<void> {
    if (session.detaching) return Promise.resolve();
    session.updateChain = session.updateChain.catch(() => {}).then(() => this.applyDocumentRegistration(session));
    return session.updateChain;
  }

  public async detach(session: PageSession): Promise<void> {
    session.detaching = true;
    this.deps.onTargetDetached(session.targetId);
    let restorationFailed = false;
    try {
      await session.updateChain.catch(() => {});
      if (session.registration) {
        await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration });
      }
      let ctxId = session.contextId;
      if (!isValidExecutionContextId(ctxId)) {
        const tree = await session.cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
        const world = await session.cdp.send<{ executionContextId?: number }>('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD });
        ctxId = world?.executionContextId;
      }
      if (!isValidExecutionContextId(ctxId)) throw new Error(this.deps.t('cdp.connection_closed'));
      await this.invokeIsolatedEvaluate(
        session.cdp,
        '(globalThis.__GRAVITYBOX_PENDING_BOOT__?.cancel(),globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose())',
        ctxId
      );
    } catch {
      restorationFailed = true;
    }
    session.cdp.close();
    if (restorationFailed) {
      this.deps.getStatus().errors.push(this.deps.t('controller.err.window_lost_restore'));
    }
  }

  public async disconnectPages(): Promise<void> {
    const staleSessions = [...this.pages.values()];
    this.pages.clear();
    for (const session of staleSessions) {
      session.detaching = true;
      this.remoteRegistry.markRemoteSessionDisconnected(session);
    }
    await Promise.allSettled(staleSessions.map(session => this.detach(session)));
  }

  public async quiescePages(): Promise<void> {
    await this.waitForSyncIdle();
    await this.disconnectPages();
  }
}
