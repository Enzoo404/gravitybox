import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import test from 'node:test';
import { HudCoordinator } from '../dist/controller/hud-coordinator.js';
import {
  configureHudForHost,
  resumeConnectionForHost,
  setLocaleForHost,
  transitionActiveSessionsToObserveOnlyForHost,
} from '../dist/controller/lifecycle-actions.js';
import {
  fetchLocalBundleSha256,
  fetchRemoteBundleHashViaCdp,
  RemoteBundleVerifier,
} from '../dist/controller/remote-bundle-verify.js';
import { StaleExecutionContextError } from '../dist/controller/types.js';

test('hud-coordinator: bootHud cache, bridge delegation, ensureMounted, disableSessionHud, and bootstrapHudOnlySession', async () => {
  const evalCalls = [];
  const syncCalls = [];
  let hudEnabled = true;
  const stopped = false;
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
  await coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: true });
  assert.ok(evalCalls.some((e) => e.includes('__GRAVITYBOX_HUD_BOOT__')));

  evalBehavior = async () => {
    throw new Error('transient eval err');
  };
  await coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: true, swallowNonStaleError: true });
  await coord.disableSessionHud(session, 10, 1, { detachBridge: true });

  evalBehavior = async () => {
    throw new StaleExecutionContextError('stale');
  };
  await assert.rejects(
    () => coord.ensureMounted(session, 10, 1, { locale: 'en', standalone: true, swallowNonStaleError: true }),
    StaleExecutionContextError,
  );
  await assert.rejects(
    () => coord.disableSessionHud(session, 10, 1, { detachBridge: false }),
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

  // bootstrapHudOnlySession: remote session enforces verifiedOrigin match (closes Origin TOCTOU)
  const remoteMismatchSess = {
    targetId: 't-remote-mismatch',
    url: 'http://127.0.0.1:41001/a',
    cdp: fakeCdp,
    sourceKind: 'remote',
    verifiedOrigin: 'http://127.0.0.1:41001',
    remoteKey: 'rk-mismatch',
    hostLabel: 'prod',
  };
  await assert.rejects(
    () => coord.bootstrapHudOnlySession(remoteMismatchSess, { id: 'f1', url: 'http://127.0.0.1:49999/hijack' }),
    /page_unverified/,
  );
  await assert.rejects(
    () => coord.bootstrapHudOnlySession(remoteMismatchSess, { id: 'f1', url: 'not-a-valid-url' }),
    /page_unverified/,
  );
  const remoteOkSess = {
    targetId: 't-remote-ok',
    url: 'http://127.0.0.1:41001/a',
    cdp: fakeCdp,
    contextId: 10,
    navigationGeneration: 1,
    sourceKind: 'remote',
    verifiedOrigin: 'http://127.0.0.1:41001',
    remoteKey: 'rk-ok',
    hostLabel: 'prod',
  };
  evalBehavior = async (_s, _cid, _gen, expr) => {
    if (expr.includes('__GRAVITYBOX_HUD_V1__ ?')) return { active: true, runtimeId: coord.hudRuntimeId };
    return undefined;
  };
  await coord.bootstrapHudOnlySession(remoteOkSess, { id: 'f1', url: 'http://127.0.0.1:41001/next' });
  assert.equal(remoteOkSess.url, 'http://127.0.0.1:41001/next');
  coord.detachTarget('t-remote-ok');

  coord.detachTarget('t-1');
  coord.dispose();
});

test('lifecycle-actions: observe-only, setLocale, resumeConnection, and configureHud branches', async () => {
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

  let locale = 'zh-Hans';
  let configuredLang = 'zh-Hans';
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
      refreshRegistration: async (s) => events.push(['refreshReg', s.targetId]),
    },
    hud: {
      clearActivePanes: () => events.push(['clearActivePanes']),
      detachTarget: (id) => events.push(['detachTarget', id]),
      attachBridge: async (s) => events.push(['attachBridge', s.targetId]),
      refreshAllForLocaleChange: async () => events.push(['refreshHudLocale']),
      ensureMounted: async (s, _c, _g, opts) => events.push(['ensureMounted', s.targetId, opts.standalone]),
      disableSessionHud: async (s, _c, _g, opts) => events.push(['disableHud', s.targetId, opts?.detachBridge]),
    },
    options: { hudEnabled: true },
    status: { mode: 'connected', errors: [] },
    getLocale: () => locale,
    setLocaleValue: (v) => { locale = v; },
    setConfiguredLanguage: (v) => { configuredLang = v; },
    getHudEnabled: () => hudEnabled,
    setHudEnabled: (v) => { hudEnabled = v; },
    effectiveHudLocale: () => locale,
    clearBootCaches: () => events.push(['clearBoot']),
    queueBootstrap: async (s) => events.push(['queueBootstrap', s.targetId]),
    publish: (mode, msg) => events.push(['publish', mode, msg]),
    t: (k) => k,
  };

  // transitionActiveSessionsToObserveOnlyForHost + error cleanup branch
  pages.set('s-detaching', makeSession('s-detaching', { detaching: true }));
  pages.set('s-err', makeSession('s-err'));
  host.sessions.installObserveFocusListener = async (s) => {
    if (s.targetId === 's-err') throw new Error('focus fail');
    events.push(['observeFocus', s.targetId]);
  };
  await transitionActiveSessionsToObserveOnlyForHost(host);
  assert.equal(pages.has('s-err'), false);
  assert.equal(pages.has('s-detaching'), true);

  // resumeConnectionForHost: with browser -> sync; without browser -> tryConnect
  await resumeConnectionForHost(host);
  assert.ok(events.some((e) => e[0] === 'sync'));
  host.sessions.browser = null;
  await resumeConnectionForHost(host);
  assert.ok(events.some((e) => e[0] === 'tryConnect'));

  // setLocaleForHost: updates HUD language and preserves debug-port-missing
  host.status.mode = 'debug-port-missing';
  await setLocaleForHost(host, 'en', 'en');
  assert.equal(locale, 'en');
  assert.equal(configuredLang, 'en');
  assert.ok(events.some((e) => e[0] === 'publish' && e[1] === 'debug-port-missing'));

  host.sessions.browser = {};
  for (const mode of ['starting', 'waiting', 'waiting-window', 'connected', 'stopped']) {
    host.status.mode = mode;
    await setLocaleForHost(host, 'zh-Hans', 'system');
  }
  hudEnabled = false;
  host.status.mode = 'connected';
  await setLocaleForHost(host, 'en', 'en');
  hudEnabled = true;
  await setLocaleForHost(host, 'zh-Hans', 'system');
  assert.equal(locale, 'zh-Hans');
  assert.equal(configuredLang, 'system');

  // configureHudForHost: disable -> observeOnly; enable -> re-mount or queueBootstrap
  await configureHudForHost(host, false);
  assert.equal(hudEnabled, false);
  pages.set('s-noctx', makeSession('s-noctx', { contextId: undefined }));
  await configureHudForHost(host, true);
  assert.equal(hudEnabled, true);
  assert.ok(events.some((e) => e[0] === 'ensureMounted' && e[1] === 's1' && e[2] === true));
  assert.ok(events.some((e) => e[0] === 'queueBootstrap' && e[1] === 's-noctx'));
});

test('remote-bundle-verify: loopback fetch, CDP hash validation, and RemoteBundleVerifier matching/rejection', async (t) => {
  const server = createHttpServer((req, res) => {
    if (req.url === '/main.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('console.log("antigravity-main");');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  const localSha = await fetchLocalBundleSha256(origin);
  assert.match(localSha, /^[0-9a-f]{64}$/);
  await assert.rejects(() => fetchLocalBundleSha256('https://example.com'));
  await assert.rejects(() => fetchRemoteBundleHashViaCdp({ evaluate: async () => ({}) }, -1));
  await assert.rejects(() => fetchRemoteBundleHashViaCdp({ evaluate: async () => ({ hash: 'bad' }) }, 1));

  const cdpRes = await fetchRemoteBundleHashViaCdp(
    { evaluate: async () => ({ hash: localSha.toUpperCase(), bytes: 32 }) },
    1,
  );
  assert.equal(cdpRes.hash, localSha);

  let cached = undefined;
  const verifier = new RemoteBundleVerifier({
    getLocalOrigins: () => [origin],
    getCachedLocalBundleSha: () => cached,
    setCachedLocalBundleSha: (sha) => { cached = sha; },
    knownBundleHashes: new Set(['c'.repeat(64)]),
    fetchRemoteHash: async (_cdp, ctxId) => {
      if (ctxId === 1) return { hash: localSha, bytes: 32 };
      if (ctxId === 2) return { hash: 'c'.repeat(64), bytes: 32 };
      if (ctxId === 3) return { hash: 'f'.repeat(64), bytes: 32 };
      throw new Error('eval failed');
    },
  });
  const fakeCdp = { evaluate: async () => ({}) };
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 1), true);
  assert.equal(cached, localSha);
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 2), true);
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 3), false);
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 4), false);
  verifier.clear();

  // HTTP 500 error & unreachable port rejection on fetchLocalBundleSha256
  const errServer = createHttpServer((_req, res) => {
    res.writeHead(500);
    res.end('boom');
  });
  await new Promise((r) => errServer.listen(0, '127.0.0.1', r));
  t.after(() => {
    errServer.closeAllConnections?.();
    return new Promise((r) => errServer.close(r));
  });
  await assert.rejects(() => fetchLocalBundleSha256(`http://127.0.0.1:${errServer.address().port}`), /HTTP 500/);
  await assert.rejects(() => fetchLocalBundleSha256('ftp://127.0.0.1:80'));

  // Concurrent local SHA fetch deduplication, invalid SHA fallback, and fetch rejection fallback
  let slowCalls = 0;
  const dedupVerifier = new RemoteBundleVerifier({
    getLocalOrigins: () => ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
    fetchLocalSha: async (o) => {
      slowCalls += 1;
      if (o.endsWith(':1')) throw new Error('offline');
      await new Promise((r) => setTimeout(r, 15));
      return localSha;
    },
    fetchRemoteHash: async () => ({ hash: localSha, bytes: 32 }),
  });
  const [m1, m2] = await Promise.all([
    dedupVerifier.verifyRemoteBundleHash(fakeCdp, 1),
    dedupVerifier.verifyRemoteBundleHash(fakeCdp, 1),
  ]);
  assert.equal(m1, true);
  assert.equal(m2, true);
  assert.equal(slowCalls <= 3, true);

  const badShaVerifier = new RemoteBundleVerifier({
    getLocalOrigins: () => ['http://127.0.0.1:1'],
    fetchLocalSha: async () => 'not-a-sha256',
    fetchRemoteHash: async () => ({ hash: localSha, bytes: 32 }),
  });
  assert.equal(await badShaVerifier.verifyRemoteBundleHash(fakeCdp, 1), false);
});
