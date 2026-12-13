import { watch, type FSWatcher } from 'node:fs';
import { HUD_BRIDGE_BINDING_NAME } from '../hud.js';
import { CDP, assertLoopback, isValidExecutionContextId } from '../cdp.js';
import {
  allowedTarget,
  discover,
  inspectBundle,
  inspectPageService,
  isApplicationRunning,
  type Endpoint,
  type PageServiceKind,
} from '../discovery.js';
import {
  cleanHostLabel,
  supportsSshRemoteBridge,
  verifyRemotePageWindow,
  type RemoteWindowVerification,
  type WindowSourceKind,
} from '../ssh-context.js';
import { SshRemoteRpcClient } from '../ssh-remote-rpc.js';
import { resolveSessionRemoteEnvironmentId } from '../remote-usage-sync.js';
import { RemoteSessionRegistry } from './remote-session-registry.js';
import {
  WORLD,
  StaleExecutionContextError,
  type AssistantStatus,
  type PageSession,
  type TranslateFn,
} from './types.js';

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

  private async verifyRemoteWindowTarget(params: {
    appVersion: string;
    antigravityPid: number;
    url: string;
    cdp: CDP;
    browserContextId?: string;
  }): Promise<RemoteWindowVerification> {
    if (this.deps.verifyRemoteWindow) {
      return this.deps.verifyRemoteWindow({
        ...params,
        localBrowserContextIds: this.localBrowserContextIds,
      });
    }
    return verifyRemotePageWindow({
      ...params,
      localBrowserContextIds: this.localBrowserContextIds,
    });
  }

  private async enforceRemoteBundleCorroboration(
    verification: RemoteWindowVerification,
    cdp: CDP,
    appVersion: string
  ): Promise<RemoteWindowVerification> {
    // P1-17: Without main.log port corroboration (`verifiedBy === 'process'`), a page in an isolated
    // browserContextId could spoof window.sshRemote in observeOnly/hudOnly modes that skip /main.js check.
    // Require either main.log corroboration or verified official /main.js corroboration before trusting RPC.
    if (
      verification.status !== 'verified' ||
      verification.identity.verifiedBy === 'process+log' ||
      this.deps.verifyRemoteWindow
    ) {
      return verification;
    }
    let verifiedOfficialBundle = false;
    try {
      const frameTree = await cdp.send('Page.getFrameTree');
      const frameId = frameTree?.frameTree?.frame?.id;
      if (typeof frameId === 'string' && frameId) {
        const world = await cdp.send('Page.createIsolatedWorld', {
          frameId,
          worldName: WORLD,
          grantUniveralAccess: false,
        });
        const ctxId = world?.executionContextId;
        if (isValidExecutionContextId(ctxId) && this.deps.verifyRemoteBundle) {
          verifiedOfficialBundle = await this.deps.verifyRemoteBundle(cdp, ctxId, appVersion);
        }
      }
    } catch {
      verifiedOfficialBundle = false;
    }
    if (!verifiedOfficialBundle) {
      return { status: 'pending', reason: 'bridge_not_ready' };
    }
    return verification;
  }

  private invalidateRemoteSessionIdentity(session: PageSession, nextOrigin?: string): void {
    if (session.sourceKind !== 'remote') return;
    this.remoteRegistry.markRemoteSessionDisconnected(session);
    session.contextId = undefined;
    session.rpcClient = undefined;
    session.bundleSha256 = undefined;
    session.verifiedBundle = undefined;
    session.domContractPassed = undefined;
    session.bootedConservative = undefined;
    session.remoteKey = undefined;
    session.hostLabel = undefined;
    session.environmentId = undefined;
    session.machineId = undefined;
    session.verifiedOrigin = undefined;
    this.deps.onTargetContextCleared(session.targetId);
    if (nextOrigin && nextOrigin !== 'null') {
      this.deps.onTargetOriginChanged(session.targetId, nextOrigin);
    }
  }

  private async reverifyRemoteOriginChange(session: PageSession, nextUrl: string): Promise<boolean> {
    if (session.sourceKind !== 'remote') return true;
    if (session.detaching || this.stopped || this.pages.get(session.targetId) !== session) {
      return false;
    }
    let nextOrigin = '';
    try {
      nextOrigin = new URL(nextUrl).origin;
    } catch {}
    if (!nextOrigin || nextOrigin === 'null' || !allowedTarget({ type: 'page', url: nextUrl }, this.deps.fixture?.origin)) {
      this.invalidateRemoteSessionIdentity(session);
      await this.detach(session);
      this.pages.delete(session.targetId);
      return false;
    }
    if (session.verifiedOrigin === nextOrigin) {
      session.url = nextUrl;
      return true;
    }
    this.invalidateRemoteSessionIdentity(session, nextOrigin);
    const endpoint = this.endpoint;
    if ((!endpoint && !this.deps.verifyRemoteWindow) || (!this.deps.verifyRemoteWindow && endpoint && !supportsSshRemoteBridge(endpoint.appVersion))) {
      await this.detach(session);
      this.pages.delete(session.targetId);
      return false;
    }
    if (!this.deps.fixture && !this.deps.verifyRemoteWindow) {
      const serviceKind = await this.inspectPageState(nextUrl, this.activeAppPath());
      if (serviceKind !== 'unlisted') {
        await this.detach(session);
        this.pages.delete(session.targetId);
        return false;
      }
    }
    const rawVerification = await this.verifyRemoteWindowTarget({
      appVersion: endpoint?.appVersion ?? '',
      antigravityPid: endpoint?.pid ?? 0,
      url: nextUrl,
      cdp: session.cdp,
      browserContextId: session.browserContextId,
    });
    const verification = await this.enforceRemoteBundleCorroboration(
      rawVerification,
      session.cdp,
      endpoint?.appVersion ?? ''
    );
    if (session.detaching || this.stopped || this.pages.get(session.targetId) !== session) {
      return false;
    }
    if (verification.status !== 'verified') {
      await this.detach(session);
      this.pages.delete(session.targetId);
      if (verification.status === 'pending') {
        this.scheduleSync(500);
      }
      return false;
    }
    const nextHostLabel = cleanHostLabel(verification.identity.hostLabel) || verification.identity.hostLabel;
    session.url = nextUrl;
    session.verifiedOrigin = nextOrigin;
    session.remoteKey = verification.identity.remoteKey;
    session.hostLabel = nextHostLabel;
    session.machineId = verification.identity.machineId;
    session.environmentId = resolveSessionRemoteEnvironmentId({
      hostLabel: nextHostLabel,
      machineId: verification.identity.machineId,
      remoteKey: verification.identity.remoteKey,
    });
    session.rpcClient = new SshRemoteRpcClient({
      cdp: session.cdp,
      getContextId: () => session.contextId,
    });
    this.remoteRegistry.upsertConnectedRemoteSession(session);
    if (!this.deps.isObserveOnly()) {
      await this.applyDocumentRegistration(session);
    }
    return true;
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
    const status = this.deps.getStatus();
    try {
      const [response, targetInfosRes] = await Promise.all([
        fetch(`http://127.0.0.1:${this.endpoint.port}/json/list`, { signal: AbortSignal.timeout(2000), redirect: 'error' }),
        typeof this.browser.send === 'function'
          ? this.browser.send('Target.getTargets').catch(() => ({ targetInfos: [] }))
          : Promise.resolve({ targetInfos: [] }),
      ]);
      const targets = (await response.json()) as { id: string; type: string; url: string; webSocketDebuggerUrl: string }[];
      const browserContextByTargetId = new Map<string, string>();
      const rawTargetInfos = (targetInfosRes as { targetInfos?: Array<{ targetId?: string; browserContextId?: string }> })?.targetInfos;
      if (Array.isArray(rawTargetInfos)) {
        for (const info of rawTargetInfos) {
          if (typeof info?.targetId === 'string' && typeof info?.browserContextId === 'string' && info.browserContextId) {
            browserContextByTargetId.set(info.targetId, info.browserContextId);
          }
        }
      }

      const permitted = targets.filter(target => allowedTarget(target, this.deps.fixture?.origin));
      const permittedIds = new Set(permitted.map(t => t.id));
      for (const pendingId of [...this.pendingRemoteTargets.keys()]) {
        if (!permittedIds.has(pendingId)) this.pendingRemoteTargets.delete(pendingId);
      }
      for (const retryId of [...this.unverifiedLocalRetries.keys()]) {
        if (!permittedIds.has(retryId)) this.unverifiedLocalRetries.delete(retryId);
      }

      for (const [id, session] of this.pages) {
        const target = permitted.find(t => t.id === id);
        if (!target) {
          this.remoteRegistry.markRemoteSessionDisconnected(session);
          await this.detach(session);
          this.pages.delete(id);
        } else {
          let prevOrigin = '';
          let nextOrigin = '';
          let prevIsFixture = false;
          let nextIsFixture = false;
          try {
            const prevU = new URL(session.url);
            const nextU = new URL(target.url);
            prevOrigin = prevU.origin;
            nextOrigin = nextU.origin;
            prevIsFixture = prevU.pathname === '/fixture';
            nextIsFixture = nextU.pathname === '/fixture';
          } catch {}
          const remoteOriginChanged =
            session.sourceKind === 'remote' &&
            Boolean(nextOrigin) &&
            nextOrigin !== 'null' &&
            nextOrigin !== session.verifiedOrigin;
          if (target.url !== session.url || remoteOriginChanged || (session.contextId === undefined && !session.detaching)) {
            try {
              if (remoteOriginChanged) {
                const originCheck = session.updateChain
                  .catch(() => {})
                  .then(() => this.reverifyRemoteOriginChange(session, target.url));
                session.updateChain = originCheck.then(
                  () => {},
                  () => {}
                );
                const reverified = await originCheck;
                if (!reverified) {
                  continue;
                }
              } else if (target.url !== session.url) {
                session.url = target.url;
                // 生产环境 SPA 同 origin 切换对话路径无需经 CDP WS 重传整本词典与引擎脚本
                if (!this.deps.isObserveOnly() && (prevOrigin !== nextOrigin || prevIsFixture !== nextIsFixture)) {
                  await this.refreshRegistration(session);
                }
              }
              await this.deps.onQueueBootstrap(session, false);
            } catch {
              this.remoteRegistry.markRemoteSessionDisconnected(session);
              await this.detach(session);
              this.pages.delete(id);
            }
          }
        }
      }

      status.errors = [];
      const activeApp = this.activeAppPath();
      let hasPendingRemoteProbe = false;
      for (const target of permitted) {
        if (this.pages.has(target.id)) continue;
        if (this.stopped) break;
        let tempCdp: CDP | undefined;
        try {
          const browserContextId = browserContextByTargetId.get(target.id);
          let sourceKind: WindowSourceKind = 'local';
          let remoteKey: string | undefined;
          let hostLabel: string | undefined;
          let machineId: string | undefined;

          if (this.deps.fixture) {
            sourceKind = 'local';
          } else {
            const serviceKind = await this.inspectPageState(target.url, activeApp);
            if (serviceKind === 'local') {
              sourceKind = 'local';
              if (browserContextId) this.localBrowserContextIds.add(browserContextId);
            } else if (serviceKind === 'foreign') {
              status.errors.push(this.deps.t('controller.err.window_unverified'));
              continue;
            } else {
              if (!this.deps.verifyRemoteWindow && !supportsSshRemoteBridge(this.endpoint.appVersion)) {
                status.errors.push(this.deps.t('controller.err.window_unverified'));
                continue;
              }
              const prevPending = this.pendingRemoteTargets.get(target.id);
              if (prevPending && prevPending.url === target.url && prevPending.exhausted) {
                status.errors.push(this.deps.t('controller.err.window_unverified'));
                continue;
              }
              const socketURL = assertLoopback(target.webSocketDebuggerUrl);
              if (Number(socketURL.port) !== this.endpoint.port) {
                throw new Error(this.deps.t('controller.err.window_port_mismatch'));
              }
              tempCdp = new CDP(socketURL.href);
              await tempCdp.connect();
              if (this.stopped) {
                tempCdp.close();
                tempCdp = undefined;
                break;
              }
              const verification = await this.verifyRemoteWindowTarget({
                appVersion: this.endpoint.appVersion,
                antigravityPid: this.endpoint.pid,
                url: target.url,
                cdp: tempCdp,
                browserContextId,
              });
              const effectiveVerification = await this.enforceRemoteBundleCorroboration(
                verification,
                tempCdp,
                this.endpoint.appVersion
              );
              if (effectiveVerification.status === 'verified') {
                sourceKind = 'remote';
                remoteKey = effectiveVerification.identity.remoteKey;
                hostLabel = cleanHostLabel(effectiveVerification.identity.hostLabel) || effectiveVerification.identity.hostLabel;
                machineId = effectiveVerification.identity.machineId;
                this.pendingRemoteTargets.delete(target.id);
              } else {
                tempCdp.close();
                tempCdp = undefined;
                if (effectiveVerification.status === 'pending') {
                  const tries = (prevPending && prevPending.url === target.url ? prevPending.tries : 0) + 1;
                  const exhausted = tries >= 30;
                  this.pendingRemoteTargets.set(target.id, { url: target.url, tries, exhausted });
                  if (!exhausted) {
                    hasPendingRemoteProbe = true;
                    continue;
                  }
                  status.errors.push(this.deps.t('controller.err.window_unverified'));
                  continue;
                }
                this.pendingRemoteTargets.delete(target.id);
                status.errors.push(this.deps.t('controller.err.window_unverified'));
                continue;
              }
            }
          }

          if (this.stopped) {
            tempCdp?.close();
            break;
          }
          const socketURL = assertLoopback(target.webSocketDebuggerUrl);
          if (Number(socketURL.port) !== this.endpoint.port) {
            tempCdp?.close();
            throw new Error(this.deps.t('controller.err.window_port_mismatch'));
          }
          const cdp = tempCdp ?? new CDP(socketURL.href);
          if (!tempCdp) await cdp.connect();
          tempCdp = undefined;
          if (this.stopped) {
            cdp.close();
            break;
          }
          const environmentId = sourceKind === 'remote'
            ? resolveSessionRemoteEnvironmentId({ hostLabel, machineId, remoteKey })
            : 'local';
          let initialOrigin: string | undefined;
          try {
            const parsedOrigin = new URL(target.url).origin;
            if (parsedOrigin && parsedOrigin !== 'null') initialOrigin = parsedOrigin;
          } catch {}
          const session: PageSession = {
            cdp,
            targetId: target.id,
            navigationGeneration: 0,
            url: target.url,
            updateChain: Promise.resolve(),
            sourceKind,
            verifiedOrigin: initialOrigin,
            remoteKey,
            environmentId,
            machineId,
            hostLabel,
            browserContextId,
            lastFocusedAt: Date.now(),
          };
          if (sourceKind === 'remote') {
            session.rpcClient = new SshRemoteRpcClient({
              cdp,
              getContextId: () => session.contextId,
            });
            this.remoteRegistry.upsertConnectedRemoteSession(session);
          } else {
            this.remoteRegistry.recordLocalFocus(session.lastFocusedAt ?? 0);
          }
          this.pages.set(target.id, session);
          cdp.on('disconnected', () => {
            this.deps.onTargetDetached(target.id);
            if (!session.detaching && this.pages.get(target.id) === session) {
              this.pages.delete(target.id);
              this.remoteRegistry.markRemoteSessionDisconnected(session);
              this.scheduleSync();
            }
          });
          cdp.on('Page.frameNavigated', event => {
            if (!event.frame?.parentId) {
              this.deps.onTargetContextCleared(target.id);
              session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
              session.contextId = undefined;
              if (session.sourceKind === 'remote' && event.frame?.url) {
                let nextOrigin = '';
                try {
                  nextOrigin = new URL(event.frame.url).origin;
                } catch {}
                if (nextOrigin && nextOrigin !== 'null' && nextOrigin !== session.verifiedOrigin) {
                  this.invalidateRemoteSessionIdentity(session, nextOrigin);
                  const nextUrl = event.frame.url;
                  const reverifyPromise = session.updateChain
                    .catch(() => {})
                    .then(async () => {
                      if (this.stopped || session.detaching || this.pages.get(target.id) !== session) {
                        return false;
                      }
                      return this.reverifyRemoteOriginChange(session, nextUrl);
                    });
                  session.updateChain = reverifyPromise.then(
                    () => {},
                    () => {}
                  );
                  void reverifyPromise
                    .then(verified => {
                      if (!verified || this.stopped || session.detaching || this.pages.get(target.id) !== session) {
                        return;
                      }
                      return this.deps.onQueueBootstrap(session);
                    })
                    .catch(() => this.scheduleSync(1500));
                  return;
                }
              }
              void this.deps.onQueueBootstrap(session).catch(() => this.scheduleSync(1500));
            }
          });
          cdp.on('Page.navigatedWithinDocument', () => this.scheduleSync());
          cdp.on('Runtime.executionContextsCleared', () => {
            this.deps.onTargetContextCleared(target.id);
            session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
            session.contextId = undefined;
            if (!session.detaching && !this.stopped) this.scheduleSync(300);
          });
          await cdp.send('Page.enable');
          await cdp.send('Runtime.enable');
          await cdp.send('Runtime.addBinding', { name: '__gravityboxLanguageChanged', executionContextName: WORLD });
          await cdp.send('Runtime.addBinding', { name: '__gravityboxWindowFocus', executionContextName: WORLD });
          await this.deps.onTargetAttached(session);
          cdp.on('Runtime.bindingCalled', event => {
            if (event.name === '__gravityboxLanguageChanged' && event.executionContextId === session.contextId && ['zh', 'en'].includes(event.payload)) {
              this.deps.onLanguageChanged(session, event.payload);
            } else if (event.name === '__gravityboxWindowFocus' && event.executionContextId === session.contextId) {
              const focusChanged = this.remoteRegistry.recordWindowFocus(session, Date.now());
              this.scheduleFocusPublish(focusChanged);
            } else if (event.name === HUD_BRIDGE_BINDING_NAME && this.deps.isHudEnabled() && event.executionContextId === session.contextId) {
              this.deps.onHudBridgeBinding(target.id, event.payload);
            }
          });
          await this.deps.onQueueBootstrap(session, false);
          if (!this.deps.isObserveOnly() && !session.detaching && !this.stopped && !session.registration && this.pages.get(target.id) === session) {
            await this.refreshRegistration(session);
          }
        } catch (error) {
          tempCdp?.close();
          const failed = this.pages.get(target.id);
          if (failed) {
            await this.detach(failed);
            this.pages.delete(target.id);
          }
          status.errors.push(
            (error as Error).message === this.deps.t('controller.err.unrecognized_structure')
              ? (error as Error).message
              : this.deps.t('controller.err.window_inject_failed')
          );
        }
      }

      const localRetryTargetIds: string[] = [];
      for (const target of permitted) {
        const session = this.pages.get(target.id);
        if (session) {
          if (!session.detaching && session.contextId === undefined) {
            localRetryTargetIds.push(target.id);
          } else {
            this.unverifiedLocalRetries.delete(target.id);
          }
          continue;
        }
        const pendingInfo = this.pendingRemoteTargets.get(target.id);
        if (pendingInfo && pendingInfo.url === target.url) {
          continue;
        }
        localRetryTargetIds.push(target.id);
      }
      if (!this.stopped && hasPendingRemoteProbe) {
        this.scheduleSync(300);
      } else if (!this.stopped && localRetryTargetIds.length > 0) {
        let shouldScheduleLocalRetry = false;
        for (const retryId of localRetryTargetIds) {
          const tries = this.unverifiedLocalRetries.get(retryId) ?? 0;
          if (tries < 20) {
            this.unverifiedLocalRetries.set(retryId, tries + 1);
            shouldScheduleLocalRetry = true;
          }
        }
        if (shouldScheduleLocalRetry) {
          this.scheduleSync(1500);
        }
      }

      this.deps.onSyncCompleted();
    } finally {
      this.syncing = false;
      for (const resolve of this.syncWaiters.splice(0)) resolve();
      if (this.syncAgain) {
        this.syncAgain = false;
        this.scheduleSync();
      }
    }
  }

  public async invokeIsolatedEvaluate(cdp: CDP, expression: string, contextId: number): Promise<any> {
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
  ): Promise<any> {
    if (
      this.stopped ||
      session.detaching ||
      !isValidExecutionContextId(contextId) ||
      session.contextId !== contextId ||
      (session.navigationGeneration ?? 0) !== generation
    ) {
      throw new StaleExecutionContextError();
    }
    const result = await this.invokeIsolatedEvaluate(session.cdp, expression, contextId);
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
    const context = await session.cdp.send('Page.createIsolatedWorld', { frameId, worldName: WORLD });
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
    const registered = await session.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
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
        const tree = await session.cdp.send('Page.getFrameTree');
        const world = await session.cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD });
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
