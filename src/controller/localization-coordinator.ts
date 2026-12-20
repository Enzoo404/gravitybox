import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { BundleCache } from '../bundle-cache.js';
import { UpstreamI18nOverlayStore } from './upstream-i18n-overlay.js';
import type { PendingItem } from '../candidates.js';
import type { CoverageReport } from '../coverage.js';
import { isValidExecutionContextId, type CDP } from '../cdp.js';
import type { Endpoint } from '../discovery.js';
import { compareLayers, type Dictionary } from '../dictionary.js';
import {
  listAllSupportedBundleVersions,
  isSupportedBundleHash,
  isAnySupportedBundleHash,
  fetchRemoteBundleHashViaCdp,
  computeBundleDictionaryCoverage,
  ADAPTIVE_FULL_TRANSLATION_MIN_COVERAGE,
  ADAPTIVE_FULL_TRANSLATION_MIN_STRINGS,
  type ExtractedString,
} from '../bundle.js';
import { runBackgroundBundleInspection } from './localization-bundle-inspector.js';
import {
  isCoverageEntryEditable,
  loadOrRefreshCoverageReport,
  prepareCoverageEditTarget,
  prepareDeepScanPayload,
  runMetadataScanReport,
} from './localization-diagnostics.js';
import {
  StaleExecutionContextError,
  type AssistantStatus,
  type PageSession,
  type TranslateFn,
} from './types.js';

export interface LocalizationCoordinatorDeps {
  getPages: () => Map<string, PageSession>;
  getEndpoint: () => Endpoint | undefined;
  getStatus: () => AssistantStatus;
  getDictionary: () => Dictionary;
  setDictionary: (dictionary: Dictionary) => void;
  getLocale: () => string;
  getEffectiveHudLocale: () => string;
  isPaused: () => boolean;
  isHudEnabled: () => boolean;
  isDormant: () => boolean;
  isStopped: () => boolean;
  isShortcutEnabled: () => boolean;
  setShortcutEnabled: (enabled: boolean) => void;
  getFixture: () => { port: number; origin: string } | undefined;
  getAppPath: () => string;
  getProfile: () => string;
  getStateDir: () => string | undefined;
  activeAppPath: () => string;
  checkPageService: (url: string, appPath: string) => Promise<boolean>;
  ensureIsolatedContext: (session: PageSession, frameId: string) => Promise<{ contextId: number; navGeneration: number } | undefined>;
  evaluateInIsolatedWorld: (session: PageSession, contextId: number, navGeneration: number, expression: string) => Promise<unknown>;
  applyDocumentRegistration: (session: PageSession) => Promise<void>;
  refreshRegistration: (session: PageSession) => Promise<void>;
  queueBootstrap: (session: PageSession, reportUnhandledError?: boolean) => Promise<void>;
  clearSharedBootCache: () => void;
  publish: (mode?: string, message?: string) => void;
  t: TranslateFn;
}

export class LocalizationCoordinator {
  public engine = '';
  public runtimeId = '';
  public bundleCache = new BundleCache();
  public readonly upstreamI18n = new UpstreamI18nOverlayStore();
  public initialBundle?: string;
  private readonly engineBootCache = new Map<string, string>();
  private lastInspectedSha?: string;
  private lastInspectedAppVersion?: string;
  private lastInspectedDictVersion?: string;
  private lastInspectedBundle?: { sha: string; extracted: ExtractedString[] };
  private inspectingBundle = false;
  private readonly adaptiveFullTranslationByBundle = new Map<string, boolean>();
  private trustedCandidates: PendingItem[] = [];
  public coverage?: CoverageReport;
  private coverageMissingForKey?: string;

  constructor(private readonly deps: LocalizationCoordinatorDeps) {}

  public async loadRuntime(): Promise<void> {
    this.engine = await readFile(new URL('../engine.js', import.meta.url), 'utf8');
    this.runtimeId = createHash('sha256').update(this.engine).digest('hex');
  }

  public clearBootCache(): void {
    this.engineBootCache.clear();
  }

  public getBundleStats(): { reads: number; bytes: number } {
    return { reads: this.bundleCache.downloads, bytes: this.bundleCache.downloadedBytes };
  }

  public getDictionaryBaseVersion(appVersion: string): string {
    return (
      listAllSupportedBundleVersions()
        .filter(v => compareLayers(v + '.json', appVersion + '.json') <= 0)
        .sort((a, b) => compareLayers(a + '.json', b + '.json'))
        .at(-1) ?? 'base'
    );
  }

  public async verifyRemoteBundleHash(cdp: Pick<CDP, 'evaluate'>, contextId: number, appVersion: string): Promise<boolean> {
    try {
      const remoteBundle = await fetchRemoteBundleHashViaCdp(cdp, contextId);
      if (isSupportedBundleHash(appVersion, remoteBundle.hash) || isAnySupportedBundleHash(remoteBundle.hash)) {
        return true;
      }
      const localBundleSha = this.deps.getStatus().bundleSha256;
      if (localBundleSha && remoteBundle.hash === localBundleSha) {
        return true;
      }
      // P1-8: 无 main.log 佐证（verifiedBy === 'process'）时严禁回退至可伪造的明文子串启发式，必须精确命中受支持指纹库或本机哈希。
      return false;
    } catch {
      return false;
    }
  }

  public verifiedBundle(session?: PageSession): boolean {
    if (this.deps.getFixture()) return true;
    if (session?.upstreamNativeLocalized === true) return true;
    if (session && session.verifiedBundle !== undefined) return session.verifiedBundle;
    const status = this.deps.getStatus();
    return isSupportedBundleHash(status.appVersion, status.bundleSha256);
  }

  public shouldUseFullTranslation(session?: PageSession): boolean {
    if (this.verifiedBundle(session)) return true;
    if (!session || session.sourceKind === 'remote') return false;
    if (!session.domContractPassed || !session.bundleSha256) return false;
    return this.adaptiveFullTranslationByBundle.get(`${session.bundleSha256}:${this.deps.getDictionary().version}`) === true;
  }

  public effectiveVerifiedStatus(): boolean {
    const pages = this.deps.getPages();
    if (pages.size === 0) return this.verifiedBundle();
    return [...pages.values()].every(s => this.verifiedBundle(s));
  }

  public effectiveDictionary(session?: PageSession, bundleSha?: string): Dictionary {
    const sha = bundleSha ?? session?.bundleSha256 ?? this.deps.getStatus().bundleSha256;
    const enabled = !this.deps.isPaused() && this.deps.getLocale() === 'zh-Hans';
    return this.upstreamI18n.resolveEffectiveDictionary(this.deps.getDictionary(), sha, enabled);
  }

  public bootEngine(url: string, session?: PageSession, opts?: { shellValidated?: boolean }): string {
    const page = new URL(url);
    const effectiveHudLocale = this.deps.getEffectiveHudLocale();
    const paused = this.deps.isPaused();
    const locale = this.deps.getLocale();
    const hudEnabled = this.deps.isHudEnabled();
    const dictionary = this.effectiveDictionary(session);
    const languageMode = paused ? 'en' : (locale === 'zh-Hans' ? 'zh' : locale);
    const fullTranslation = this.shouldUseFullTranslation(session);
    const conservative = !fullTranslation;
    const shellValidated = opts?.shellValidated === true;
    const normalizedPath = page.pathname === '/fixture' ? '/fixture' : '/';
    const key = `engine:${page.origin}${normalizedPath}:${dictionary.version}:${conservative}:${hudEnabled}:${paused}:${effectiveHudLocale}:${shellValidated}:${this.runtimeId}`;
    const cached = this.engineBootCache.get(key);
    if (cached) return cached;
    const source = `if(typeof window==='undefined'||window.self===window.top){delete globalThis.__GRAVITYBOX_ATTACH_DEEP_SCAN__;globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({
      origin: page.origin,
      path: normalizedPath,
      dictionary,
      conservative,
      runtimeId: this.runtimeId,
      shortcutEnabled: this.deps.isShortcutEnabled(),
      hudEnabled,
      translationEnabled: !paused,
      languageMode,
      locale: effectiveHudLocale,
      shellValidated,
    })};\n${this.engine}\n}`;
    if (this.engineBootCache.size < 32) this.engineBootCache.set(key, source);
    return source;
  }

  public shouldInspectBundleInBackground(localSession?: PageSession): boolean {
    const endpoint = this.deps.getEndpoint();
    if (
      this.deps.getFixture() ||
      this.deps.isPaused() ||
      !endpoint ||
      !localSession ||
      localSession.upstreamNativeLocalized === true ||
      this.inspectingBundle
    ) {
      return false;
    }
    return (
      this.lastInspectedAppVersion !== endpoint.appVersion ||
      this.lastInspectedSha !== localSession.bundleSha256 ||
      this.lastInspectedDictVersion !== this.deps.getDictionary().version
    );
  }

  /**
   * 完整翻译模式下的页面引导：执行官包指纹校验、DOM 结构契约校验、引擎注入或热更新与词典版本确认。
   * 返回 { contextId, navGeneration } 以便调用方继续同步 HUD。
   */
  public async bootstrapSession(
    session: PageSession,
    frame: { id: string; url: string }
  ): Promise<{ contextId: number; navGeneration: number } | undefined> {
    const isRemote = session.sourceKind === 'remote';
    const endpoint = this.deps.getEndpoint();
    const status = this.deps.getStatus();
    const fixture = this.deps.getFixture();

    if (!fixture && endpoint && !isRemote) {
      const activeApp = this.deps.activeAppPath();
      if (!await this.deps.checkPageService(frame.url, activeApp)) {
        throw new Error(this.deps.t('controller.err.page_unverified'));
      }
      const bundle = await this.bundleCache.read(
        activeApp,
        endpoint.pid,
        endpoint.appVersion,
        new URL(frame.url).origin,
        undefined,
        'local'
      );
      session.bundleSha256 = bundle.hash;
      session.verifiedBundle = isSupportedBundleHash(endpoint.appVersion, bundle.hash);
      status.bundleSha256 = bundle.hash;
      status.bundleCacheHit = bundle.cacheHit;
      status.unverifiedVersion = !this.effectiveVerifiedStatus();
      if (bundle.source) this.initialBundle = bundle.source;
      if (!this.deps.isPaused() && this.deps.getLocale() === 'zh-Hans') {
        const updated = await this.upstreamI18n.ensureForOrigin(new URL(frame.url).origin, bundle.hash, {
          bundleSource: bundle.source,
          appVersion: endpoint.appVersion,
        });
        if (updated) {
          this.clearBootCache();
          this.deps.clearSharedBootCache();
        }
      }
    }

    session.url = frame.url;
    type EngineRuntimeState = {
      active?: boolean;
      runtimeId?: string;
      version?: string;
      languageMode?: string;
      hudOnly?: boolean;
    };
    let previous: EngineRuntimeState | undefined;
    let navGeneration = session.navigationGeneration ?? 0;
    const existingContextId = session.contextId;
    if (isValidExecutionContextId(existingContextId)) {
      try {
        previous = (await this.deps.evaluateInIsolatedWorld(
          session,
          existingContextId,
          navGeneration,
          'globalThis.__GRAVITYBOX_ENGINE_V1__?.state()'
        )) as EngineRuntimeState | undefined;
      } catch (err) {
        if (err instanceof StaleExecutionContextError) {
          return undefined;
        }
        if (session.contextId === existingContextId) session.contextId = undefined;
      }
    } else {
      session.contextId = undefined;
    }

    let isolatedContextId = session.contextId;
    if (!isValidExecutionContextId(isolatedContextId) || !previous?.active) {
      const created = await this.deps.ensureIsolatedContext(session, frame.id);
      if (!created) return undefined;
      isolatedContextId = created.contextId;
      navGeneration = created.navGeneration;
    } else {
      navGeneration = session.navigationGeneration ?? 0;
    }

    const assertContextFresh = () => {
      if (
        this.deps.isStopped() ||
        session.detaching ||
        session.contextId !== isolatedContextId ||
        (session.navigationGeneration ?? 0) !== navGeneration
      ) {
        throw new StaleExecutionContextError();
      }
    };
    const evalIsolated = (expression: string) =>
      this.deps.evaluateInIsolatedWorld(session, isolatedContextId!, navGeneration, expression);

    if (!fixture && endpoint && isRemote) {
      const activeApp = this.deps.activeAppPath();
      const bundle = await this.bundleCache.read(
        activeApp,
        endpoint.pid,
        endpoint.appVersion,
        new URL(frame.url).origin,
        () => {
          assertContextFresh();
          return fetchRemoteBundleHashViaCdp(session.cdp, isolatedContextId!);
        },
        session.remoteKey ?? 'remote'
      );
      assertContextFresh();
      session.bundleSha256 = bundle.hash;
      session.verifiedBundle = isSupportedBundleHash(endpoint.appVersion, bundle.hash);
      status.bundleCacheHit = bundle.cacheHit;
      status.unverifiedVersion = !this.effectiveVerifiedStatus();
    }

    const sessionVerified = this.verifiedBundle(session);
    if (!sessionVerified) {
      if (/^\/(?:onboarding|oauth|auth|login|sign-in)(?:\/|$)/i.test(new URL(frame.url).pathname)) {
        throw new Error(this.deps.t('controller.err.onboarding_skipped'));
      }
      const contract = await evalIsolated(
        `(async()=>{for(let i=0;i<30;i++){if(!!document.body&&((!!document.querySelector('[aria-label*="Sidebar" i],[aria-label*="侧边栏"],[aria-label*="边栏"],[data-testid*="sidebar" i],[data-testid="agent-input-box"]')&&!!document.querySelector('[data-testid="model-selector-trigger"],a[href="/history"],a[href="/customizations"],[data-testid="agent-input-box"],textarea,input'))||(/^\\/(?:settings(?:\\/[^?#]*)?|settings-standalone)$/.test(location.pathname)&&!!document.querySelector('[role="dialog"][aria-label="Settings"],[role="dialog"][aria-label="设置"],[data-testid*="settings"]')&&!!document.querySelector('[role="tablist"],nav,[role="navigation"],[data-testid="settings-sidebar"],[data-testid="settings-main-scroller"]'))||(location.pathname==='/terminal-standalone'&&!!document.querySelector('.xterm,.monaco-editor,[data-testid*="terminal"]'))))return true;await new Promise(r=>setTimeout(r,100));}return false;})()`
      );
      if (!contract) throw new Error(this.deps.t('controller.err.unrecognized_structure'));
      session.domContractPassed = true;
    }

    const desiredFullTranslation = this.shouldUseFullTranslation(session);
    const desiredConservative = !desiredFullTranslation;
    if (
      (session.registeredVerifiedBundle !== undefined && session.registeredVerifiedBundle !== sessionVerified) ||
      (session.registeredFullTranslation !== undefined && session.registeredFullTranslation !== desiredFullTranslation)
    ) {
      await this.deps.applyDocumentRegistration(session);
    }
    if (this.deps.isDormant() || this.deps.isStopped() || session.detaching) return undefined;
    assertContextFresh();
    if (!previous?.active) {
      previous = (await evalIsolated('globalThis.__GRAVITYBOX_ENGINE_V1__?.state()')) as EngineRuntimeState | undefined;
    }
    if (this.deps.isDormant() || this.deps.isStopped() || session.detaching) return undefined;

    const paused = this.deps.isPaused();
    const hudEnabled = this.deps.isHudEnabled();
    const dictionary = this.effectiveDictionary(session);
    const locale = this.deps.getLocale();
    const preservedManualEn = !paused && session.languageMode === 'en';
    const conservativeModeChanged = session.bootedConservative !== undefined && session.bootedConservative !== desiredConservative;
    const hudOnlyModeChanged = Boolean(previous?.hudOnly) !== paused;

    if (previous?.active && previous.runtimeId === this.runtimeId && !conservativeModeChanged && !hudOnlyModeChanged) {
      if (previous.version === dictionary.version) await evalIsolated('globalThis.__GRAVITYBOX_ENGINE_V1__.refresh()');
      else await evalIsolated(`globalThis.__GRAVITYBOX_ENGINE_V1__.update(${JSON.stringify(dictionary)})`);
      const desiredLanguageMode = paused ? 'en' : preservedManualEn ? 'en' : (locale === 'zh-Hans' ? 'zh' : 'en');
      if (!paused && !fixture && previous.languageMode && previous.languageMode !== desiredLanguageMode) {
        await evalIsolated(`globalThis.__GRAVITYBOX_ENGINE_V1__?.toggleLanguage?.(${JSON.stringify(desiredLanguageMode)})`);
      }
    } else {
      if (previous?.active) {
        await evalIsolated(
          hudEnabled
            ? 'globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.({keepHud:true})'
            : '(globalThis.__GRAVITYBOX_ENGINE_V1__?.dispose?.(),globalThis.__GRAVITYBOX_HUD_V1__?.dispose?.())'
        );
      }
      if (hudEnabled) await evalIsolated('globalThis.__GRAVITYBOX_HUD_V1__?.setStandalone?.(false)').catch(() => {});
      await evalIsolated(this.bootEngine(session.url, session, { shellValidated: true }));
      session.bootedConservative = desiredConservative;
      if ((fixture || preservedManualEn) && !paused && (previous?.languageMode === 'en' || preservedManualEn)) {
        await evalIsolated('globalThis.__GRAVITYBOX_ENGINE_V1__?.toggleLanguage?.("en")');
      }
    }

    if (session.bootedConservative === undefined) session.bootedConservative = desiredConservative;
    let state: EngineRuntimeState | undefined;
    for (let i = 0; i < 25; i++) {
      assertContextFresh();
      state = (await evalIsolated('globalThis.__GRAVITYBOX_ENGINE_V1__?.state()')) as EngineRuntimeState | undefined;
      if (state?.version === dictionary.version) break;
      await new Promise(r => setTimeout(r, 100));
    }
    if (state?.version !== dictionary.version) throw new Error(this.deps.t('controller.err.dict_version_unconfirmed'));
    session.languageMode = state.languageMode ?? 'zh';
    return { contextId: isolatedContextId!, navGeneration };
  }

  /** 后台异步对比界面包指纹，提取界面串并检测未译新词，不阻塞前台窗口注入与翻译。 */
  public async inspectBundleInBackground(origin: string, appVersion: string, initialSource?: string): Promise<void> {
    const self = this;
    const state = {
      upstreamI18n: this.upstreamI18n,
      get lastInspectedSha() { return self.lastInspectedSha; },
      set lastInspectedSha(v: string | undefined) { self.lastInspectedSha = v; },
      get lastInspectedAppVersion() { return self.lastInspectedAppVersion; },
      set lastInspectedAppVersion(v: string | undefined) { self.lastInspectedAppVersion = v; },
      get lastInspectedDictVersion() { return self.lastInspectedDictVersion; },
      set lastInspectedDictVersion(v: string | undefined) { self.lastInspectedDictVersion = v; },
      get lastInspectedBundle() { return self.lastInspectedBundle; },
      set lastInspectedBundle(v: { sha: string; extracted: ExtractedString[] } | undefined) { self.lastInspectedBundle = v; },
      get inspectingBundle() { return self.inspectingBundle; },
      set inspectingBundle(v: boolean) { self.inspectingBundle = v; },
      adaptiveFullTranslationByBundle: this.adaptiveFullTranslationByBundle,
      get trustedCandidates() { return self.trustedCandidates; },
      set trustedCandidates(v: PendingItem[]) { self.trustedCandidates = v; },
      clearBootCache: () => this.clearBootCache(),
      verifiedBundle: (session?: PageSession) => this.verifiedBundle(session),
      effectiveDictionary: (session?: PageSession, bundleSha?: string) => this.effectiveDictionary(session, bundleSha),
    };
    await runBackgroundBundleInspection(this.deps, state, origin, appVersion, initialSource);
  }

  public recomputeSessionVerifications(): void {
    const endpoint = this.deps.getEndpoint();
    if (!endpoint) return;
    const status = this.deps.getStatus();
    status.dictionaryBaseVersion = this.getDictionaryBaseVersion(endpoint.appVersion);
    if (!this.deps.getFixture()) {
      for (const session of this.deps.getPages().values()) {
        if (session.bundleSha256) {
          session.verifiedBundle = isSupportedBundleHash(endpoint.appVersion, session.bundleSha256);
        }
      }
    }
    status.unverifiedVersion = !this.effectiveVerifiedStatus();
  }

  public syncConnectedModeStatus(): void {
    const pages = this.deps.getPages();
    if (this.deps.isPaused() || !pages.size) return;
    const status = this.deps.getStatus();
    const endpoint = this.deps.getEndpoint();
    const isVerified = this.effectiveVerifiedStatus();
    status.mode = isVerified ? 'connected' : 'adaptive';
    status.message = isVerified
      ? this.deps.t('status.connected_watch')
      : status.newStringsCount
        ? this.deps.t('status.connected_adaptive_new', { version: endpoint?.appVersion ?? '', count: status.newStringsCount })
        : this.deps.t('status.connected_adaptive', { version: endpoint?.appVersion ?? '' });
  }

  public async refreshBundleVerification(): Promise<void> {
    if (!this.deps.getEndpoint()) return;
    this.recomputeSessionVerifications();
    if (!this.deps.isPaused()) {
      const changedSessions = [...this.deps.getPages().values()].filter(session => {
        if (session.detaching) return false;
        const nextVerified = this.verifiedBundle(session);
        const nextFull = this.shouldUseFullTranslation(session);
        return session.registeredVerifiedBundle !== nextVerified || session.registeredFullTranslation !== nextFull;
      });
      if (changedSessions.length > 0) {
        this.clearBootCache();
        this.deps.clearSharedBootCache();
        await Promise.allSettled(
          changedSessions.map(async session => {
            await this.deps.refreshRegistration(session);
            await this.deps.queueBootstrap(session, false);
          })
        );
      }
    }
    this.syncConnectedModeStatus();
    this.deps.publish();
  }

  public async applyDictionary(dictionary: Dictionary): Promise<void> {
    this.deps.setDictionary(dictionary);
    this.recomputeSessionVerifications();
    if (this.lastInspectedBundle) {
      const effectiveDict = this.effectiveDictionary(undefined, this.lastInspectedBundle.sha);
      const bundleCoverage = computeBundleDictionaryCoverage(this.lastInspectedBundle.extracted, effectiveDict);
      const highConfidenceAdaptive =
        bundleCoverage.total >= ADAPTIVE_FULL_TRANSLATION_MIN_STRINGS &&
        bundleCoverage.coverage >= ADAPTIVE_FULL_TRANSLATION_MIN_COVERAGE;
      this.adaptiveFullTranslationByBundle.set(`${this.lastInspectedBundle.sha}:${dictionary.version}`, highConfidenceAdaptive);
      this.lastInspectedDictVersion = dictionary.version;
    }
    this.clearBootCache();
    this.deps.clearSharedBootCache();
    const status = this.deps.getStatus();
    status.dictionaryVersion = dictionary.version;
    status.entries = Object.keys(dictionary.entries).length;
    status.errors = [];
    if (this.deps.isPaused()) {
      this.deps.publish();
      return;
    }
    const results = await Promise.allSettled(
      [...this.deps.getPages().values()].map(async session => {
        await this.deps.refreshRegistration(session);
        await this.deps.queueBootstrap(session);
      })
    );
    if (results.some(result => result.status === 'rejected')) {
      status.errors.push(this.deps.t('controller.err.partial_dict_update'));
    }
    this.syncConnectedModeStatus();
    this.deps.publish();
  }

  public async configureShortcut(enabled: boolean): Promise<void> {
    if (!this.deps.getFixture()) return;
    this.deps.setShortcutEnabled(enabled);
    this.clearBootCache();
    this.deps.clearSharedBootCache();
    await Promise.allSettled(
      [...this.deps.getPages().values()].map(async session => {
        await this.deps.refreshRegistration(session);
        const ctxId = session.contextId;
        const navGen = session.navigationGeneration ?? 0;
        if (isValidExecutionContextId(ctxId) && !session.detaching) {
          await this.deps.evaluateInIsolatedWorld(
            session,
            ctxId,
            navGen,
            `globalThis.__GRAVITYBOX_ENGINE_V1__?.setShortcutEnabled(${enabled})`
          );
        }
      })
    );
  }

  public async toggleLanguage(mode?: 'zh' | 'en'): Promise<void> {
    const pages = this.deps.getPages();
    if (this.deps.isPaused() || !pages.size) return;
    await Promise.allSettled(
      [...pages.values()].map(async session => {
        const ctxId = session.contextId;
        const navGen = session.navigationGeneration ?? 0;
        if (isValidExecutionContextId(ctxId) && !session.detaching) {
          await this.deps.evaluateInIsolatedWorld(
            session,
            ctxId,
            navGen,
            `globalThis.__GRAVITYBOX_ENGINE_V1__?.toggleLanguage(${mode ? JSON.stringify(mode) : ''})`
          );
        }
      })
    );
  }

  private diagnosticsState() {
    const self = this;
    return {
      get coverage() { return self.coverage; },
      set coverage(v: CoverageReport | undefined) { self.coverage = v; },
      get coverageMissingForKey() { return self.coverageMissingForKey; },
      set coverageMissingForKey(v: string | undefined) { self.coverageMissingForKey = v; },
      effectiveDictionary: () => this.effectiveDictionary(),
    };
  }

  public async coverageReport(): Promise<CoverageReport | undefined> {
    return loadOrRefreshCoverageReport(this.deps, this.diagnosticsState());
  }

  public coverageEditable(entry: CoverageReport['entries'][number]): boolean {
    return isCoverageEntryEditable(entry);
  }

  public async prepareCoverageEdit(key: unknown) {
    return prepareCoverageEditTarget(this.deps, this.diagnosticsState(), key);
  }

  public async prepareDeepScan() {
    return prepareDeepScanPayload(this.deps, this.diagnosticsState());
  }

  public async metadataScan(signal: AbortSignal, nativeInput?: unknown, onCommit?: () => void) {
    return runMetadataScanReport(this.deps, this.diagnosticsState(), signal, nativeInput, onCommit);
  }
}
