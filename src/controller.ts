import { isValidExecutionContextId, type CDP } from './cdp.js';
import { allowedTarget, type Endpoint } from './discovery.js';
import { normalizeLocale, translate } from './i18n.js';
import type { LiveLanguageServerStatus, QuotaData } from './accounts.js';
import {
  type RemoteQuotaOverview,
  type RemoteSessionConnectionState,
  type RemoteSessionState,
  type ConnectedRemoteRpcTarget,
  type AssistantStatus,
  type ConnectionState,
  type HudState,
  type PageSession,
} from './controller/types.js';
import type { PreflightProbe } from './controller/preflight-probe.js';
import type { HudCoordinator } from './controller/hud-coordinator.js';
import type { CdpSessionManager } from './controller/cdp-session-manager.js';
import type { RemoteBundleVerifier } from './controller/remote-bundle-verify.js';
import {
  createInitialAssistantStatus,
  deriveOrthogonalStatusStates,
  refreshStatusForPublish,
  resolveSyncCompletedDisplay,
} from './controller/status-state.js';
import { wireControllerCoordinators, type ControllerOptions } from './controller/wire-deps.js';
import {
  configureHudForHost,
  setLocaleForHost,
  type ControllerLifecycleHost,
} from './controller/lifecycle-actions.js';

export type {
  RemoteSessionConnectionState,
  RemoteSessionState,
  ConnectedRemoteRpcTarget,
  AssistantStatus,
  ConnectionState,
  HudState,
  PageSession,
};
export { deriveOrthogonalStatusStates };

export class Controller {
  private locale = 'zh-Hans';
  private configuredLanguage = 'zh-Hans';
  private hudEnabled = true;
  private controlChain: Promise<void> = Promise.resolve();

  private readonly sessions: CdpSessionManager;
  private readonly hud: HudCoordinator;
  private readonly remoteBundleVerifier: RemoteBundleVerifier;
  private readonly preflightProbe: PreflightProbe;

  status: AssistantStatus;

  private get observeOnly() {
    return !this.hudEnabled;
  }
  private get dormant() {
    return this.observeOnly;
  }

  /** @internal 兼容测试直接检查/注入内部句柄 */
  public get pages() { return this.sessions.pages; }
  public get endpoint() { return this.sessions.endpoint; }
  public set endpoint(value: Endpoint | undefined) { this.sessions.endpoint = value; }
  public get browser() { return this.sessions.browser; }
  public set browser(value: CDP | undefined) { this.sessions.browser = value; }
  public get remoteSessions() { return this.sessions.remoteRegistry.remoteSessions; }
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

  constructor(private options: ControllerOptions) {
    const initialLocale = normalizeLocale(options.locale ?? '') ?? 'zh-Hans';
    this.locale = initialLocale;
    this.configuredLanguage = options.configuredLanguage ?? initialLocale;
    this.hudEnabled = options.hudEnabled !== false;

    this.status = createInitialAssistantStatus({
      hudEnabled: this.hudEnabled,
      locale: this.effectiveStatusLocale(),
      configuredLanguage: this.configuredLanguage,
      startingMessage: this.t('status.starting'),
    });

    const wired = wireControllerCoordinators({
      options: this.options,
      getStatus: () => this.status,
      getLocale: () => this.locale,
      getEffectiveHudLocale: () => this.effectiveHudLocale(),
      isHudEnabled: () => this.hudEnabled,
      isObserveOnly: () => this.observeOnly,
      isDormant: () => this.dormant,
      boot: (url) => this.boot(url),
      clearBootCaches: () => this.clearBootCaches(),
      queueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      handleSyncCompleted: () => this.handleSyncCompleted(),
      getActiveSshWindowsSummary: () => this.getActiveSshWindowsSummary(),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    });
    this.sessions = wired.sessions;
    this.hud = wired.hud;
    this.remoteBundleVerifier = wired.remoteBundleVerifier;
    this.preflightProbe = wired.preflightProbe;
  }

  private lifecycleHost(): ControllerLifecycleHost {
    return {
      sessions: this.sessions,
      hud: this.hud,
      options: this.options,
      status: this.status,
      getLocale: () => this.locale,
      setLocaleValue: v => { this.locale = v; },
      setConfiguredLanguage: v => { this.configuredLanguage = v; },
      getHudEnabled: () => this.hudEnabled,
      setHudEnabled: v => { this.hudEnabled = v; },
      effectiveHudLocale: () => this.effectiveHudLocale(),
      clearBootCaches: () => this.clearBootCaches(),
      queueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    };
  }

  private clearBootCaches(): void {
    this.hud.clearBootCache();
  }

  private boot(url: string): string {
    return this.hudEnabled ? this.hud.bootHud(url, true) : '';
  }

  private publish(mode?: string, message?: string): void {
    const nextSnapshot = refreshStatusForPublish({
      status: this.status,
      mode,
      message,
      effectiveLocale: this.effectiveStatusLocale(),
      configuredLanguage: this.configuredLanguage,
      hudEnabled: this.hudEnabled,
      pages: [...this.sessions.pages.values()],
      sshSummary: this.getActiveSshWindowsSummary(),
      focusedContextKey: this.getFocusedContextKey(),
      remoteObservedVersion: this.getRemoteObservedVersion(),
    });
    this.options.onStatus(nextSnapshot);
  }

  private handleSyncCompleted(): void {
    const display = resolveSyncCompletedDisplay({
      hudEnabled: this.hudEnabled,
      pageCount: this.sessions.pages.size,
      t: (key, params) => this.t(key, params),
    });
    this.publish(display.mode, display.message);
  }

  public async start(): Promise<void> {
    await this.hud.loadRuntime();
    this.sessions.watchProfiles();
    await this.sessions.tryConnect();
  }

  public async sync(): Promise<void> {
    return this.sessions.sync();
  }

  /** @internal 兼容测试调用 */
  public refreshRegistration(session: PageSession): Promise<void> {
    return this.sessions.refreshRegistration(session);
  }

  /** @internal 兼容测试调用 */
  public verifyRemoteBundleHash(cdp: Pick<CDP, 'evaluate'>, contextId: number): Promise<boolean> {
    return this.remoteBundleVerifier.verifyRemoteBundleHash(cdp, contextId);
  }

  /** @internal 页面引导入口（纯 HUD / 观察模式） */
  public queueBootstrap(session: PageSession, reportUnhandledError = true): Promise<void> {
    if (session.detaching) return Promise.resolve();
    session.updateChain = session.updateChain
      .catch(() => {})
      .then(async () => {
        if (this.sessions.stopped || session.detaching || this.sessions.pages.get(session.targetId) !== session) return;
        const tree = await session.cdp.send<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree');
        const frame = tree.frameTree.frame;
        if (!allowedTarget({ type: 'page', url: frame.url }, this.options.fixture?.origin)) return;
        const isRemote = session.sourceKind === 'remote';
        if (isRemote) {
          let liveOrigin = '';
          try {
            liveOrigin = new URL(frame.url).origin;
          } catch {}
          if (!session.verifiedOrigin || !liveOrigin || liveOrigin === 'null' || liveOrigin !== session.verifiedOrigin) {
            throw new Error(this.t('controller.err.page_unverified'));
          }
        }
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
          return;
        }
        await this.hud.bootstrapHudOnlySession(session, frame);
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

  /** @internal 兼容测试调用 */
  public disconnectPages(): Promise<void> {
    return this.sessions.disconnectPages();
  }

  public setLocale(nextLocale: string, configuredLanguage?: string): Promise<void> {
    return this.enqueueControl(() => setLocaleForHost(this.lifecycleHost(), nextLocale, configuredLanguage));
  }

  public setPrivacyMaskAccounts(masked: boolean): Promise<void> {
    return this.enqueueControl(async () => {
      this.options.privacyMaskAccounts = Boolean(masked);
      await this.hud.setPrivacyMaskAccounts(Boolean(masked));
    });
  }

  public configureHud(enabled: boolean): Promise<void> {
    return this.enqueueControl(() => configureHudForHost(this.lifecycleHost(), enabled));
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
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => RemoteQuotaOverview;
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
    getQuotaOverview?: (quota: QuotaData, nowMs: number) => RemoteQuotaOverview;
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
    this.remoteBundleVerifier.clear();
    await this.controlChain.catch(() => {});
    await this.sessions.quiescePages();
    this.sessions.closeBrowser();
    this.publish('stopped', this.status.errors.length ? this.t('status.stopped_with_errors') : this.t('status.stopped'));
  }
}
