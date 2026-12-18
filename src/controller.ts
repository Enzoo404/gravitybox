import type { CoverageReport } from './coverage.js';
import { isStaleCdpContextError, isValidExecutionContextId, type CDP } from './cdp.js';
import { allowedTarget, type Endpoint } from './discovery.js';
import type { Dictionary } from './dictionary.js';
import { normalizeLocale, translate } from './i18n.js';
import type { LiveLanguageServerStatus, QuotaData } from './accounts.js';
import {
  StaleExecutionContextError,
  type RemoteQuotaOverview,
  type RemoteSessionConnectionState,
  type RemoteSessionState,
  type ConnectedRemoteRpcTarget,
  type AssistantStatus,
  type ConnectionState,
  type HudState,
  type LocalizationState,
  type PageSession,
} from './controller/types.js';
import type { PreflightProbe } from './controller/preflight-probe.js';
import type { LocalizationCoordinator } from './controller/localization-coordinator.js';
import type { HudCoordinator } from './controller/hud-coordinator.js';
import type { CdpSessionManager } from './controller/cdp-session-manager.js';
import {
  createInitialAssistantStatus,
  deriveOrthogonalStatusStates,
  isUpstreamNativeChinese,
  normalizeUpstreamLocaleTag,
  refreshStatusForPublish,
  resolveSyncCompletedDisplay,
} from './controller/status-state.js';
import { wireControllerCoordinators, type ControllerOptions } from './controller/wire-deps.js';
import {
  configureHudForHost,
  pauseForHost,
  resumeInternalForHost,
  setLocaleForHost,
  transitionActiveSessionsToObserveOnlyForHost,
  type ControllerLifecycleHost,
} from './controller/lifecycle-actions.js';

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
export { normalizeUpstreamLocaleTag, isUpstreamNativeChinese, deriveOrthogonalStatusStates };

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

  constructor(private options: ControllerOptions) {
    const initialLocale = normalizeLocale(options.locale ?? '') ?? (options.initiallyPaused ? 'en' : 'zh-Hans');
    this.locale = initialLocale;
    this.configuredLanguage = options.configuredLanguage ?? initialLocale;
    this.hasTargetDictionary = options.hasTargetDictionary ?? (initialLocale !== 'en');
    this.paused = options.initiallyPaused === true || initialLocale === 'en' || !this.hasTargetDictionary;
    this.hudEnabled = options.hudEnabled !== false;

    this.status = createInitialAssistantStatus({
      paused: this.paused,
      hudEnabled: this.hudEnabled,
      locale: this.effectiveStatusLocale(),
      configuredLanguage: this.configuredLanguage,
      hasTargetDictionary: this.hasTargetDictionary,
      dictionaryVersion: options.dictionary.version,
      entriesCount: Object.keys(options.dictionary.entries).length,
      startingMessage: this.t('status.starting'),
    });

    const wired = wireControllerCoordinators({
      options: this.options,
      getStatus: () => this.status,
      getLocale: () => this.locale,
      getEffectiveHudLocale: () => this.effectiveHudLocale(),
      isPaused: () => this.paused,
      isHudEnabled: () => this.hudEnabled,
      isObserveOnly: () => this.observeOnly,
      isDormant: () => this.dormant,
      boot: (url, session) => this.boot(url, session),
      clearBootCaches: () => this.clearBootCaches(),
      queueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      handleSyncCompleted: () => this.handleSyncCompleted(),
      getActiveSshWindowsSummary: () => this.getActiveSshWindowsSummary(),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    });
    this.sessions = wired.sessions;
    this.hud = wired.hud;
    this.localization = wired.localization;
    this.preflightProbe = wired.preflightProbe;
  }

  private lifecycleHost(): ControllerLifecycleHost {
    return {
      sessions: this.sessions,
      hud: this.hud,
      localization: this.localization,
      options: this.options,
      status: this.status,
      getPaused: () => this.paused,
      setPaused: v => { this.paused = v; },
      getLocale: () => this.locale,
      setLocaleValue: v => { this.locale = v; },
      setConfiguredLanguage: v => { this.configuredLanguage = v; },
      getHasTargetDictionary: () => this.hasTargetDictionary,
      setHasTargetDictionary: v => { this.hasTargetDictionary = v; },
      getHudEnabled: () => this.hudEnabled,
      setHudEnabled: v => { this.hudEnabled = v; },
      effectiveHudLocale: () => this.effectiveHudLocale(),
      clearBootCaches: () => this.clearBootCaches(),
      transitionActiveSessionsToHudOnly: () => this.transitionActiveSessionsToHudOnly(),
      queueBootstrap: (session, reportUnhandledError) => this.queueBootstrap(session, reportUnhandledError),
      publish: (mode, message) => this.publish(mode, message),
      t: (key, params) => this.t(key, params),
    };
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
    const nextSnapshot = refreshStatusForPublish({
      status: this.status,
      mode,
      message,
      effectiveLocale: this.effectiveStatusLocale(),
      configuredLanguage: this.configuredLanguage,
      locale: this.locale,
      hasTargetDictionary: this.hasTargetDictionary,
      paused: this.paused,
      hudEnabled: this.hudEnabled,
      isVerified: this.localization.effectiveVerifiedStatus(),
      pages: [...this.sessions.pages.values()],
      sshSummary: this.getActiveSshWindowsSummary(),
      focusedContextKey: this.getFocusedContextKey(),
      remoteObservedVersion: this.getRemoteObservedVersion(),
      bundleStats: this.localization.getBundleStats(),
    });
    this.options.onStatus(nextSnapshot);
  }

  private handleSyncCompleted(): void {
    try {
      const display = resolveSyncCompletedDisplay({
        paused: this.paused,
        pageCount: this.sessions.pages.size,
        isVerified: this.localization.effectiveVerifiedStatus(),
        appVersion: this.sessions.endpoint?.appVersion ?? '',
        newStringsCount: this.status.newStringsCount,
        t: (key, params) => this.t(key, params),
      });
      this.publish(display.mode, display.message);

      const localSession = [...this.sessions.pages.values()].find(s => s.sourceKind !== 'remote');
      if (this.localization.shouldInspectBundleInBackground(localSession)) {
        try {
          const origin = new URL(localSession!.url).origin;
          const initialBundle = this.localization.initialBundle;
          this.localization.initialBundle = undefined;
          void this.inspectBundleInBackground(origin, this.sessions.endpoint!.appVersion, initialBundle);
        } catch {}
      }
      // 低频复探 2.41.1+ SPA 无刷新切换官方语言：仅对支持 chrome.i18n 的 2.41.0+ 版本生效，且仅在翻转时重引导。
      const activeAppVer = this.sessions.endpoint?.appVersion ?? '';
      const mayHaveUpstreamChromeI18n = /^2\.(?:4[1-9]|[5-9]\d)\.|^[3-9]\./.test(activeAppVer);
      if (!this.paused && this.locale === 'zh-Hans' && mayHaveUpstreamChromeI18n) {
        for (const session of this.sessions.pages.values()) {
          if (session.detaching || !isValidExecutionContextId(session.contextId)) continue;
          const prevNative = Boolean(session.upstreamNativeLocalized);
          void this.probeSessionUpstreamLocale(session).then(() => {
            if (session.detaching || this.sessions.stopped) return;
            const nextNative = isUpstreamNativeChinese(session.upstreamLocale);
            if (nextNative !== prevNative) {
              void this.queueBootstrap(session, false).catch(() => {});
            }
          }).catch(() => {});
        }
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
      // Antigravity 2.41.1+ exposes its active official locale via main-world chrome.i18n.getUILanguage()
      // while leaving <html lang="en"> unchanged. Probe main world first, then fall back to isolated-world <html lang>.
      let normalized: string | null = null;
      if (typeof session.cdp.evaluate === 'function') {
        try {
          const mainLang: unknown = await session.cdp.evaluate(
            "(() => { try { const u = globalThis.chrome?.i18n?.getUILanguage?.(); return typeof u === 'string' ? u.trim() : ''; } catch { return ''; } })()"
          );
          normalized = normalizeUpstreamLocaleTag(mainLang);
        } catch {}
      }
      if (!normalized) {
        const htmlLang: unknown = await this.sessions.evaluateInIsolatedWorld(
          session,
          ctxId,
          session.navigationGeneration ?? 0,
          "(() => { try { const l = document.documentElement?.getAttribute?.('lang'); return typeof l === 'string' ? l.trim() : ''; } catch { return ''; } })()"
        );
        normalized = normalizeUpstreamLocaleTag(htmlLang);
      }
      session.upstreamLocale = normalized;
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
        const tree = await session.cdp.send<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree');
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
            let hudFallbackMounted = false;
            if (this.hudEnabled) {
              try {
                await this.hud.bootstrapHudOnlySession(session, frame);
                hudFallbackMounted = true;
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
            if (hudFallbackMounted) {
              const errMsg =
                localizationError instanceof Error &&
                localizationError.message === this.t('controller.err.unrecognized_structure')
                  ? localizationError.message
                  : this.t('controller.err.window_inject_failed');
              if (!this.status.errors.includes(errMsg)) {
                this.status.errors.push(errMsg);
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
          const isStaleContextErr =
            err instanceof StaleExecutionContextError || isStaleCdpContextError(err);
          if (isStaleContextErr) {
            if (!session.detaching && !this.sessions.stopped) {
              session.contextId = undefined;
              this.sessions.scheduleSync(300);
            }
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

  /** @internal 兼容测试调用 */
  public disconnectPages(): Promise<void> {
    return this.sessions.disconnectPages();
  }

  /** @internal 兼容测试调用 */
  public async transitionActiveSessionsToHudOnly(): Promise<void> {
    await this.sessions.waitForSyncIdle();
    if (!this.hudEnabled) {
      await transitionActiveSessionsToObserveOnlyForHost(this.lifecycleHost());
      return;
    }
    const hudLocale = this.effectiveHudLocale();
    for (const [id, session] of [...this.sessions.pages.entries()]) {
      if (session.detaching) continue;
      let shouldDetach = false;
      try {
        const hudTransitionTask = session.updateChain.catch(() => {}).then(async () => {
            if (session.detaching || this.sessions.stopped || this.sessions.pages.get(id) !== session) return;
            const tree = await session.cdp.send<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree');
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
    return this.enqueueControl(() => pauseForHost(this.lifecycleHost()));
  }

  public resume(): Promise<void> {
    return this.enqueueControl(() => resumeInternalForHost(this.lifecycleHost()));
  }

  public setLocale(
    nextLocale: string,
    configuredLanguage?: string,
    options?: { dictionary?: Dictionary; hasTargetDictionary?: boolean; translationEnabled?: boolean }
  ): Promise<void> {
    return this.enqueueControl(() => setLocaleForHost(this.lifecycleHost(), nextLocale, configuredLanguage, options));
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
    await this.controlChain.catch(() => {});
    await this.sessions.quiescePages();
    this.sessions.closeBrowser();
    this.publish('stopped', this.status.errors.length ? this.t('status.stopped_with_errors') : this.t('status.stopped'));
  }
}
