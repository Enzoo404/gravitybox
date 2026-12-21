import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HudCoordinator } from '../dist/controller/hud-coordinator.js';
import {
  configureHudForHost,
  pauseForHost,
  resumeHudOnlyForHost,
  resumeInternalForHost,
  setLocaleForHost,
  transitionActiveSessionsToObserveOnlyForHost,
} from '../dist/controller/lifecycle-actions.js';
import { runBackgroundBundleInspection } from '../dist/controller/localization-bundle-inspector.js';
import {
  isCoverageEntryEditable,
  loadOrRefreshCoverageReport,
  prepareCoverageEditTarget,
  prepareDeepScanPayload,
  runMetadataScanReport,
} from '../dist/controller/localization-diagnostics.js';
import { StaleExecutionContextError } from '../dist/controller/types.js';
import { createCoverage } from '../dist/coverage.js';

function makeDictionary(version = '1.0.0', entries = { Settings: '设置' }) {
  return {
    version,
    locale: 'zh-Hans',
    entries,
    patterns: [],
    exact: new Map(Object.entries(entries)),
    normalized: new Map(Object.entries(entries).map(([k, v]) => [k.replace(/\s+/g, ' ').trim(), v])),
    layerCounts: { builtin: Object.keys(entries).length, incremental: 0, personal: 0 },
  };
}

test('localization-diagnostics: editability, coverage load/refresh/recount, edit target, and deep-scan guards', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gb-ctrl-diag-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  assert.equal(isCoverageEntryEditable({ key: 'Save', confidence: 'ui', status: 'missing', sources: [] }), true);
  assert.equal(isCoverageEntryEditable({ key: 'Save', confidence: 'ui', status: 'native', sources: [] }), false);
  assert.equal(isCoverageEntryEditable({ key: 'Save', confidence: 'literal', status: 'missing', sources: [] }), false);

  let status = { appVersion: '2.42.0', bundleSha256: 'sha-a' };
  let dict = makeDictionary('1.0.0', { Settings: '设置', '@ui:/settings|button|Submit': '提交' });
  let fixture = undefined;
  let endpoint = undefined;
  const published = [];
  const deps = {
    getEndpoint: () => endpoint,
    getStatus: () => status,
    getDictionary: () => dict,
    getFixture: () => fixture,
    getAppPath: () => '/Users/demo/NonExistent.app',
    getProfile: () => '/Users/demo/profile',
    getStateDir: () => stateDir,
    activeAppPath: () => '/Users/demo/NonExistent.app',
    publish: (mode, msg) => published.push([mode, msg]),
    t: (key) => key,
  };
  const state = {
    coverage: undefined,
    coverageMissingForKey: undefined,
    effectiveDictionary: () => dict,
  };

  // ENOENT memoizes coverageMissingForKey
  assert.equal(await loadOrRefreshCoverageReport(deps, state), undefined);
  assert.equal(state.coverageMissingForKey, '2.42.0:sha-a');

  // Write saved coverage.json with mismatched version -> ignored; then matching version -> loaded & refreshed on dict bump
  const reportsDir = join(stateDir, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const initialReport = createCoverage(
    [
      {
        id: 'main.js',
        scope: 'web',
        source: 'const x = { title: "Settings", label: "Submit" }; const y = "Literal Hint";',
      },
      { id: 'app.asar/menu.js', scope: 'native', source: '"Native Menu"' },
    ],
    dict,
    '2.42.0',
    'sha-a',
  );
  const submitEntry = initialReport.entries.find((e) => e.key === 'Submit');
  if (submitEntry) {
    submitEntry.sources = ['Visible UI /settings button'];
  }
  delete initialReport.statusCounts;
  writeFileSync(join(reportsDir, 'coverage.json'), JSON.stringify({ ...initialReport, appVersion: '1.0.0' }));
  state.coverageMissingForKey = undefined;
  assert.equal(await loadOrRefreshCoverageReport(deps, state), undefined);

  writeFileSync(join(reportsDir, 'coverage.json'), JSON.stringify(initialReport));
  state.coverageMissingForKey = undefined;
  const loaded = await loadOrRefreshCoverageReport(deps, state);
  assert.ok(loaded?.statusCounts);

  // Dictionary version changes -> refreshes translations, clears observations on changed entries, sets literal missing -> review
  const loadedSettings = loaded.entries.find((e) => e.key === 'Settings');
  if (loadedSettings) loadedSettings.observed = 'verified';
  dict = makeDictionary('2.0.0', { Settings: '系统设置', '@ui:/settings|button|Submit': '提交确认' });
  const refreshed = await loadOrRefreshCoverageReport(deps, state);
  assert.equal(refreshed?.dictionaryVersion, '2.0.0');
  const settingsEntry = refreshed?.entries.find((e) => e.key === 'Settings');
  assert.equal(settingsEntry?.translation, '系统设置');
  assert.equal(settingsEntry?.observed, undefined);

  // prepareCoverageEditTarget: non-string throw, non-editable throw, general key & scoped key success
  await assert.rejects(() => prepareCoverageEditTarget(deps, state, 123), /select_entry/);
  await assert.rejects(() => prepareCoverageEditTarget(deps, state, 'Literal Hint'), /not_editable/);
  const generalEdit = await prepareCoverageEditTarget(deps, state, 'Settings');
  assert.equal(generalEdit.key, 'Settings');
  assert.equal(generalEdit.value, '系统设置');
  const editTarget = await prepareCoverageEditTarget(deps, state, 'Submit');
  assert.equal(editTarget.key, '@ui:/settings|button|Submit');
  assert.equal(editTarget.value, '提交确认');

  // Version mismatch invalidates cached coverage
  status = { appVersion: '2.43.0', bundleSha256: 'sha-b' };
  assert.equal(await loadOrRefreshCoverageReport(deps, state), undefined);
  assert.equal(state.coverage, undefined);

  // prepareDeepScanPayload & runMetadataScanReport error guards (fixture unsupported + unconnected app)
  fixture = { port: 9999, origin: 'http://127.0.0.1:9999' };
  await assert.rejects(() => prepareDeepScanPayload(deps, state), /fixture_unsupported/);
  fixture = undefined;
  await assert.rejects(() => prepareDeepScanPayload(deps, state), /connect_app_first/);
  await assert.rejects(() => runMetadataScanReport(deps, state, new AbortController().signal), /connect_app_first/);
});

test('localization-bundle-inspector: extraction, PII filtering, report writes, conservative upgrade, and upstream overlay push', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gb-ctrl-bi-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const dict = makeDictionary('1.0.0', {
    Settings: '设置',
    Dashboard: '总览',
    Accounts: '账号',
    Usage: '用量',
    Insights: '洞察',
  });
  const status = { newStringsCount: 0, bundleSha256: '', pendingListPath: '' };
  const refreshed = [];
  const bootstrapped = [];
  const published = [];
  const pages = new Map([
    [
      'p1',
      {
        targetId: 'p1',
        detaching: false,
        sourceKind: 'local',
        bundleSha256: '',
        domContractPassed: true,
        bootedConservative: true,
        upstreamNativeLocalized: false,
      },
    ],
    [
      'p-skip',
      {
        targetId: 'p-skip',
        detaching: true,
        sourceKind: 'local',
        bundleSha256: '',
      },
    ],
  ]);

  let stopped = false;
  let paused = false;
  let verified = false;
  let overlayUpdated = true;
  const deps = {
    getPages: () => pages,
    getStatus: () => status,
    getDictionary: () => dict,
    getLocale: () => 'zh-Hans',
    isPaused: () => paused,
    isDormant: () => false,
    isStopped: () => stopped,
    getStateDir: () => stateDir,
    refreshRegistration: async (s) => refreshed.push(s.targetId),
    queueBootstrap: async (s) => bootstrapped.push(s.targetId),
    clearSharedBootCache: () => {},
    publish: (mode, msg) => published.push([mode, msg]),
    t: (key) => key,
  };
  const state = {
    upstreamI18n: {
      ensureForOrigin: async () => overlayUpdated,
    },
    inspectingBundle: false,
    adaptiveFullTranslationByBundle: new Map(),
    trustedCandidates: [],
    clearBootCache: () => {},
    verifiedBundle: () => verified,
    effectiveDictionary: () => dict,
  };

  // Early returns when already inspecting or stopped
  state.inspectingBundle = true;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', 'const a = "Hello";');
  assert.equal(status.bundleSha256, '');
  state.inspectingBundle = false;
  stopped = true;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', 'const a = "Hello";');
  assert.equal(status.bundleSha256, '');
  stopped = false;

  // Source with valid English UI strings + PII strings that must be filtered out
  const sampleSource = `
    export const ui = {
      title: "Configure Workspace",
      label: "Manage Settings",
      emailLeak: "alice@example.invalid",
      urlLeak: "https://example.invalid/secret",
      pathLeak: "/Users/demo/private",
      keyLeak: "AIzaSyDummyKey1234567890",
    };
  `;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', sampleSource);
  assert.ok(status.bundleSha256.length === 64);
  assert.equal(state.inspectingBundle, false);
  // Every trusted candidate must be PII-free
  for (const c of state.trustedCandidates) {
    assert.ok(!c.key.includes('example.invalid'));
    assert.ok(!c.key.includes('/Users/demo'));
    assert.ok(!c.key.includes('AIza'));
  }
  assert.ok(published.some(([m]) => m === 'adaptive'));
  const uiJson = JSON.parse(readFileSync(join(stateDir, 'reports/ui-strings-2.42.0.json'), 'utf8'));
  assert.equal(uiJson.appVersion, '2.42.0');

  // Re-running with same sha + dictVersion short-circuits immediately
  const prevPubCount = published.length;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', sampleSource);
  assert.equal(published.length, prevPubCount);

  // Re-running with new dictVersion reuses lastInspectedBundle cache + verified branch
  verified = true;
  dict.version = '1.1.0';
  pages.get('p1').bundleSha256 = status.bundleSha256;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', sampleSource);
  assert.equal(state.lastInspectedDictVersion, '1.1.0');

  // Paused stops before publishing
  paused = true;
  dict.version = '1.2.0';
  const beforePausedPub = published.length;
  await runBackgroundBundleInspection(deps, state, 'http://127.0.0.1:9222', '2.42.0', sampleSource);
  assert.equal(published.length, beforePausedPub);
});

test('hud-coordinator: bootHud cache, bridge delegation, ensureMounted, disableSessionHud, and bootstrapHudOnlySession', async () => {
  const evalCalls = [];
  const syncCalls = [];
  let hudEnabled = true;
  let stopped = false;
  let pageVerified = true;
  let evalBehavior = async (_s, _cid, _gen, expr) => {
    evalCalls.push(expr);
    if (expr.includes('__GRAVITYBOX_HUD_V1__ ?')) return { active: false, runtimeId: 'old' };
    return undefined;
  };
  let ensureContextResult = { contextId: 42, navGeneration: 2 };

  const coord = new HudCoordinator({
    getEndpoint: () => ({ pid: 1, port: 9222, appVersion: '2.42.0' }),
    getFixture: () => undefined,
    getEffectiveHudLocale: () => 'zh-Hans',
    isHudEnabled: () => hudEnabled,
    isStopped: () => stopped,
    activeAppPath: () => '/Applications/Antigravity.app',
    checkPageService: async () => pageVerified,
    ensureIsolatedContext: async (session) => {
      if (ensureContextResult) {
        session.contextId = ensureContextResult.contextId;
        session.navigationGeneration = ensureContextResult.navGeneration;
      }
      return ensureContextResult;
    },
    evaluateInIsolatedWorld: (s, cid, gen, expr) => evalBehavior(s, cid, gen, expr),
    scheduleSync: (ms) => syncCalls.push(ms),
    t: (k) => k,
  });

  await coord.loadRuntime();
  assert.ok(coord.hudRuntime.length > 0);
  const b1 = coord.bootHud('http://127.0.0.1:9222/index.html', true);
  const b2 = coord.bootHud('http://127.0.0.1:9222/index.html', true);
  assert.equal(b1, b2);
  coord.clearBootCache();

  // Delegation methods smoke
  const fakeCdp = { send: async () => ({}), on: () => {}, off: () => {} };
  const session = {
    targetId: 't-1',
    url: 'http://127.0.0.1:9222/app',
    cdp: fakeCdp,
    contextId: 10,
    navigationGeneration: 1,
    sourceKind: 'remote',
    remoteKey: 'rk-1',
    hostLabel: 'prod',
  };
  await coord.attachBridge(session);
  coord.updateTargetOrigin('t-1', 'http://127.0.0.1:9222');
  coord.handleRawBindingPayload('t-1', '{}');
  coord.detachTargetPanes('t-1');
  coord.clearActivePanes();
  await coord.refreshAllForLocaleChange();
  await coord.setPrivacyMaskAccounts(true);
  await coord.refreshAllForPricingChange();
  hudEnabled = false;
  await coord.refreshAllForPricingChange();
  hudEnabled = true;

  // ensureMounted: injects when inactive + swallows non-stale error when requested + rethrows stale
  await coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: false, syncEngineBootFlag: true });
  assert.ok(evalCalls.some((e) => e.includes('__GRAVITYBOX_HUD_BOOT__')));
  assert.ok(evalCalls.some((e) => e.includes('__GRAVITYBOX_BOOT__.hudEnabled=true')));

  evalBehavior = async () => {
    throw new Error('transient eval err');
  };
  await coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: true, swallowNonStaleError: true });
  await coord.disableSessionHud(session, 10, 1, { syncEngineBootFlag: true, detachBridge: true });

  evalBehavior = async () => {
    throw new StaleExecutionContextError('stale');
  };
  await assert.rejects(
    () => coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: true, swallowNonStaleError: true }),
    StaleExecutionContextError,
  );
  await assert.rejects(
    () => coord.disableSessionHud(session, 10, 1, { syncEngineBootFlag: false }),
    StaleExecutionContextError,
  );

  // bootstrapHudOnlySession: unverified local page rejects
  const localSess = { targetId: 't-local', url: 'http://127.0.0.1:9222/a', cdp: fakeCdp, sourceKind: 'local' };
  pageVerified = false;
  await assert.rejects(
    () => coord.bootstrapHudOnlySession(localSess, { id: 'f1', url: 'http://127.0.0.1:9222/a' }),
    /page_unverified/,
  );
  pageVerified = true;

  // Stale context during probe schedules sync
  localSess.contextId = 15;
  await coord.bootstrapHudOnlySession(localSess, { id: 'f1', url: 'http://127.0.0.1:9222/a' });
  assert.equal(syncCalls.length, 1);

  // Active HUD matching runtimeId skips reinjection; inactive HUD injects
  evalBehavior = async (_s, _cid, _gen, expr) => {
    if (expr.includes('__GRAVITYBOX_HUD_V1__ ?')) return { active: true, runtimeId: coord.hudRuntimeId };
    return undefined;
  };
  await coord.bootstrapHudOnlySession(localSess, { id: 'f1', url: 'http://127.0.0.1:9222/a' });
  assert.equal(localSess.languageMode, 'en');

  // Missing contextId -> calls ensureIsolatedContext -> injects fresh HUD
  localSess.contextId = undefined;
  evalBehavior = async () => undefined;
  await coord.bootstrapHudOnlySession(localSess, { id: 'f1', url: 'http://127.0.0.1:9222/a' });
  assert.equal(localSess.contextId, 42);

  // ensureIsolatedContext returns undefined -> schedules sync
  localSess.contextId = undefined;
  ensureContextResult = undefined;
  await coord.bootstrapHudOnlySession(localSess, { id: 'f1', url: 'http://127.0.0.1:9222/a' });
  assert.equal(syncCalls.length, 2);

  coord.detachTarget('t-1');
  coord.dispose();
});

test('lifecycle-actions: observe-only, pause, resume, setLocale, and configureHud across paused/active/native-upstream states', async () => {
  const events = [];
  const makeSession = (id, extra = {}) => ({
    targetId: id,
    detaching: false,
    contextId: 11,
    navigationGeneration: 1,
    registration: 'reg-1',
    updateChain: Promise.resolve(),
    cdp: { send: async (m) => events.push(['cdp', id, m]) },
    ...extra,
  });

  let paused = false;
  let locale = 'zh-Hans';
  let configuredLang = 'zh-Hans';
  let hasTargetDict = true;
  let hudEnabled = true;

  const pages = new Map([['s1', makeSession('s1')]]);
  const host = {
    sessions: {
      browser: {},
      stopped: false,
      pages,
      waitForSyncIdle: async () => {},
      evaluateInIsolatedWorld: async (_s, _cid, _gen, expr) => events.push(['eval', expr]),
      installObserveFocusListener: async (s) => events.push(['observeFocus', s.targetId]),
      remoteRegistry: { markRemoteSessionDisconnected: (s) => events.push(['remoteDisc', s.targetId]) },
      detach: async (s) => events.push(['detach', s.targetId]),
      sync: async () => events.push(['sync']),
      tryConnect: async () => events.push(['tryConnect']),
      resetRetryState: () => events.push(['resetRetry']),
      applyDocumentRegistration: async (s) => events.push(['applyDocReg', s.targetId]),
      refreshRegistration: async (s) => events.push(['refreshReg', s.targetId]),
      closeBrowser: () => events.push(['closeBrowser']),
      clearReconnectionTimer: () => events.push(['clearReconnect']),
    },
    hud: {
      clearActivePanes: () => events.push(['clearActivePanes']),
      detachTarget: (id) => events.push(['detachTarget', id]),
      attachBridge: async (s) => events.push(['attachBridge', s.targetId]),
      refreshAllForLocaleChange: async () => events.push(['refreshHudLocale']),
      ensureMounted: async (s, _c, _g, opts) => events.push(['ensureMounted', s.targetId, opts.standalone]),
      disableSessionHud: async (s, _c, _g, opts) => events.push(['disableHud', s.targetId, opts?.detachBridge]),
    },
    localization: {
      applyDictionary: async () => events.push(['applyDict']),
    },
    options: { hudEnabled: true, dictionary: makeDictionary() },
    status: { mode: 'connected', errors: [], dictionaryVersion: '1.0.0', entries: 1 },
    getPaused: () => paused,
    setPaused: (v) => {
      paused = v;
    },
    getLocale: () => locale,
    setLocaleValue: (v) => {
      locale = v;
    },
    setConfiguredLanguage: (v) => {
      configuredLang = v;
    },
    getHasTargetDictionary: () => hasTargetDict,
    setHasTargetDictionary: (v) => {
      hasTargetDict = v;
    },
    getHudEnabled: () => hudEnabled,
    setHudEnabled: (v) => {
      hudEnabled = v;
    },
    effectiveHudLocale: () => (paused ? 'en' : locale),
    clearBootCaches: () => events.push(['clearBoot']),
    transitionActiveSessionsToHudOnly: async () => events.push(['toHudOnly']),
    queueBootstrap: async (s) => events.push(['queueBootstrap', s.targetId]),
    publish: (mode, msg) => events.push(['publish', mode, msg]),
    t: (k) => k,
  };

  // transitionActiveSessionsToObserveOnlyForHost + error cleanup branch
  pages.set(
    's-err',
    makeSession('s-err', {
      cdp: {
        send: async () => {
          throw new Error('gone');
        },
      },
      updateChain: Promise.resolve(),
    }),
  );
  host.sessions.installObserveFocusListener = async (s) => {
    if (s.targetId === 's-err') throw new Error('focus fail');
    events.push(['observeFocus', s.targetId]);
  };
  await transitionActiveSessionsToObserveOnlyForHost(host);
  assert.equal(pages.has('s-err'), false);
  assert.equal(pages.get('s1').languageMode, 'en');

  // pauseForHost (normal + debug-port-missing)
  await pauseForHost(host);
  assert.equal(paused, true);
  assert.ok(events.some((e) => e[0] === 'refreshHudLocale'));

  host.sessions.browser = null;
  host.status.mode = 'debug-port-missing';
  await pauseForHost(host);
  assert.ok(events.some((e) => e[0] === 'publish' && e[1] === 'debug-port-missing'));

  // resumeInternalForHost from paused + locale='en' + browser sync failure fallback
  host.sessions.browser = {};
  host.sessions.sync = async () => {
    throw new Error('sync broke');
  };
  locale = 'en';
  await resumeInternalForHost(host);
  assert.equal(paused, false);
  assert.equal(locale, 'zh-Hans');
  assert.equal(configuredLang, 'zh-Hans');
  assert.ok(events.some((e) => e[0] === 'closeBrowser'));
  host.sessions.sync = async () => events.push(['sync']);

  // setLocaleForHost: en pauses -> zh-Hans resumes from paused -> zh-Hans dictionary update while active
  await setLocaleForHost(host, 'en');
  assert.equal(paused, true);
  await setLocaleForHost(host, 'zh-Hans', 'zh-Hans', { dictionary: makeDictionary('2.0.0', { Ok: '确定' }) });
  assert.equal(paused, false);
  await setLocaleForHost(host, 'zh-Hans', 'zh-Hans', { dictionary: makeDictionary('3.0.0', { Ok: '好的' }) });
  assert.ok(events.some((e) => e[0] === 'applyDict'));

  // configureHudForHost: active enable/disable with upstreamNativeLocalized, then paused enable/disable
  pages.get('s1').upstreamNativeLocalized = true;
  await configureHudForHost(host, true);
  assert.ok(events.some((e) => e[0] === 'ensureMounted' && e[2] === true));
  await configureHudForHost(host, false);
  assert.ok(events.some((e) => e[0] === 'disableHud' && e[2] === true));

  paused = true;
  await configureHudForHost(host, true);
  assert.ok(events.some((e) => e[0] === 'toHudOnly'));
  await configureHudForHost(host, false);
  assert.ok(events.some((e) => e[0] === 'publish' && e[2] === 'status.paused_keep'));

  await resumeHudOnlyForHost(host);
});
