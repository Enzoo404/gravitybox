import assert from 'node:assert/strict';
import test from 'node:test';
import {
  enforceRemoteBundleCorroboration,
  invalidateRemoteSessionIdentity,
  reverifyRemoteOriginChange,
  verifyRemoteWindowTarget,
} from '../dist/controller/cdp-remote-verify.js';
import { WORLD } from '../dist/controller/types.js';

function createMockRegistry() {
  const disconnected = [];
  const upserted = [];
  return {
    disconnected,
    upserted,
    markRemoteSessionDisconnected(session) {
      disconnected.push(session.targetId);
    },
    upsertConnectedRemoteSession(session) {
      upserted.push({
        targetId: session.targetId,
        remoteKey: session.remoteKey,
        hostLabel: session.hostLabel,
      });
    },
  };
}

function createRemoteSession(overrides = {}) {
  return {
    targetId: 'target-remote-1',
    sourceKind: 'remote',
    url: 'http://127.0.0.1:41001/index.html',
    browserContextId: 'ctx-remote-1',
    detaching: false,
    contextId: 17,
    rpcClient: { placeholder: true },
    bundleSha256: 'sha-old',
    verifiedBundle: true,
    domContractPassed: true,
    bootedConservative: false,
    remoteKey: 'remote-key-old',
    hostLabel: 'old-box.example',
    environmentId: 'ssh:old',
    machineId: 'machine-old',
    verifiedOrigin: 'http://127.0.0.1:41001',
    cdp: {
      send: async () => ({}),
      evaluate: async () => null,
    },
    ...overrides,
  };
}

function createHost(session, overrides = {}) {
  const pages = new Map();
  if (session) pages.set(session.targetId, session);
  const remoteRegistry = createMockRegistry();
  const calls = {
    contextCleared: [],
    originChanged: [],
    detached: [],
    scheduledSync: [],
    docRegistered: [],
    inspected: [],
  };
  const host = {
    endpoint: { appVersion: '2.41.1', pid: 4321, port: 9222, host: '127.0.0.1' },
    stopped: false,
    pages,
    remoteRegistry,
    localBrowserContextIds: new Set(['ctx-local']),
    fixtureOrigin: undefined,
    hasFixture: false,
    verifyRemoteWindow: undefined,
    verifyRemoteBundle: undefined,
    isObserveOnly: () => false,
    activeAppPath: () => '/Applications/Antigravity.app',
    inspectPageState: async (url, appPath) => {
      calls.inspected.push({ url, appPath });
      return 'unlisted';
    },
    onTargetContextCleared: (targetId) => {
      calls.contextCleared.push(targetId);
    },
    onTargetOriginChanged: (targetId, origin) => {
      calls.originChanged.push({ targetId, origin });
    },
    detach: async (s) => {
      calls.detached.push(s.targetId);
    },
    scheduleSync: (delayMs) => {
      calls.scheduledSync.push(delayMs);
    },
    applyDocumentRegistration: async (s) => {
      calls.docRegistered.push(s.targetId);
    },
    ...overrides,
  };
  return { host, calls, remoteRegistry };
}

function makeProcessVerification(overrides = {}) {
  return {
    status: 'verified',
    identity: {
      verifiedBy: 'process',
      remoteKey: 'ssh-key-new',
      hostLabel: '  dev-node.internal  ',
      machineId: 'machine-new',
      ...overrides,
    },
  };
}

test('enforceRemoteBundleCorroboration: bypasses non-verified and custom verifyRemoteWindow, but enforces bundle check for process+log', async () => {
  let sendCount = 0;
  const cdp = {
    send: async () => {
      sendCount++;
      return {};
    },
    evaluate: async () => null,
  };
  const session = createRemoteSession({ cdp });
  const { host } = createHost(session);

  const pending = { status: 'pending', reason: 'not_ready' };
  assert.equal(await enforceRemoteBundleCorroboration(host, pending, cdp, '2.41.1'), pending);
  assert.equal(sendCount, 0);

  const customHost = createHost(session, {
    verifyRemoteWindow: async () => makeProcessVerification(),
  }).host;
  const processOnly = makeProcessVerification({ verifiedBy: 'process' });
  assert.equal(await enforceRemoteBundleCorroboration(customHost, processOnly, cdp, '2.41.1'), processOnly);
  assert.equal(sendCount, 0);

  // BIH-01: process+log must NOT short-circuit /main.js SHA-256 corroboration
  const processLog = makeProcessVerification({ verifiedBy: 'process+log' });
  const processLogRes = await enforceRemoteBundleCorroboration(host, processLog, cdp, '2.41.1');
  assert.deepEqual(processLogRes, { status: 'pending', reason: 'bridge_not_ready' });
  assert.equal(sendCount, 1);
});

test('enforceRemoteBundleCorroboration: enforces isolated-world /main.js corroboration and fails closed on errors', async () => {
  const processOnly = makeProcessVerification({ verifiedBy: 'process' });
  const sendCalls = [];
  const bundleChecks = [];
  const cdpOk = {
    send: async (method, params) => {
      sendCalls.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 88 };
      return {};
    },
    evaluate: async () => null,
  };
  const session = createRemoteSession({ cdp: cdpOk });
  const { host: hostOk } = createHost(session, {
    verifyRemoteBundle: async (_cdp, ctxId, appVersion) => {
      bundleChecks.push({ ctxId, appVersion });
      return true;
    },
  });

  const verified = await enforceRemoteBundleCorroboration(hostOk, processOnly, cdpOk, '2.41.1');
  assert.equal(verified, processOnly);
  assert.deepEqual(sendCalls, [
    { method: 'Page.getFrameTree', params: undefined },
    {
      method: 'Page.createIsolatedWorld',
      params: { frameId: 'frame-main', worldName: WORLD, grantUniveralAccess: false },
    },
  ]);
  assert.deepEqual(bundleChecks, [{ ctxId: 88, appVersion: '2.41.1' }]);

  const failCases = [
    {
      name: 'missing frameId',
      cdp: { send: async () => ({ frameTree: { frame: {} } }), evaluate: async () => null },
      verifyRemoteBundle: async () => true,
    },
    {
      name: 'invalid executionContextId',
      cdp: {
        send: async (method) =>
          method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'f1' } } } : { executionContextId: 0 },
        evaluate: async () => null,
      },
      verifyRemoteBundle: async () => true,
    },
    {
      name: 'missing verifyRemoteBundle callback',
      cdp: cdpOk,
      verifyRemoteBundle: undefined,
    },
    {
      name: 'verifyRemoteBundle returns false',
      cdp: cdpOk,
      verifyRemoteBundle: async () => false,
    },
    {
      name: 'cdp.send throws',
      cdp: {
        send: async () => {
          throw new Error('target closed');
        },
        evaluate: async () => null,
      },
      verifyRemoteBundle: async () => true,
    },
  ];

  for (const fc of failCases) {
    const { host } = createHost(session, { verifyRemoteBundle: fc.verifyRemoteBundle });
    const res = await enforceRemoteBundleCorroboration(host, processOnly, fc.cdp, '2.41.1');
    assert.deepEqual(res, { status: 'pending', reason: 'bridge_not_ready' }, fc.name);
  }
});

test('verifyRemoteWindowTarget: delegates to custom hook and falls back to verifyRemotePageWindow', async () => {
  const session = createRemoteSession();
  let observedLocalIds = null;
  const customResult = makeProcessVerification();
  const { host: customHost } = createHost(session, {
    verifyRemoteWindow: async (params) => {
      observedLocalIds = params.localBrowserContextIds;
      return customResult;
    },
  });
  const resCustom = await verifyRemoteWindowTarget(customHost, {
    appVersion: '2.41.1',
    antigravityPid: 4321,
    url: 'http://127.0.0.1:41001/',
    cdp: session.cdp,
    browserContextId: 'ctx-remote-1',
  });
  assert.equal(resCustom, customResult);
  assert.equal(observedLocalIds, customHost.localBrowserContextIds);

  const { host: fallbackHost } = createHost(session);
  const resUnsupported = await verifyRemoteWindowTarget(fallbackHost, {
    appVersion: '2.30.0',
    antigravityPid: 4321,
    url: 'http://127.0.0.1:41001/',
    cdp: session.cdp,
    browserContextId: 'ctx-remote-1',
  });
  assert.equal(resUnsupported.status, 'rejected');
});

test('invalidateRemoteSessionIdentity: skips non-remote and clears all identity fields safely', () => {
  const localSession = createRemoteSession({ sourceKind: 'local' });
  const { host: localHost, calls: localCalls, remoteRegistry: localReg } = createHost(localSession);
  invalidateRemoteSessionIdentity(localHost, localSession, 'http://127.0.0.1:42000');
  assert.equal(localReg.disconnected.length, 0);
  assert.equal(localCalls.contextCleared.length, 0);
  assert.equal(localSession.verifiedOrigin, 'http://127.0.0.1:41001');

  const remoteSession = createRemoteSession();
  const { host, calls, remoteRegistry } = createHost(remoteSession);
  invalidateRemoteSessionIdentity(host, remoteSession, 'null');
  assert.deepEqual(remoteRegistry.disconnected, ['target-remote-1']);
  assert.deepEqual(calls.contextCleared, ['target-remote-1']);
  assert.deepEqual(calls.originChanged, []);
  assert.equal(remoteSession.contextId, undefined);
  assert.equal(remoteSession.rpcClient, undefined);
  assert.equal(remoteSession.bundleSha256, undefined);
  assert.equal(remoteSession.remoteKey, undefined);
  assert.equal(remoteSession.hostLabel, undefined);
  assert.equal(remoteSession.environmentId, undefined);
  assert.equal(remoteSession.machineId, undefined);
  assert.equal(remoteSession.verifiedOrigin, undefined);

  invalidateRemoteSessionIdentity(host, remoteSession, 'http://127.0.0.1:42000');
  assert.deepEqual(calls.originChanged, [{ targetId: 'target-remote-1', origin: 'http://127.0.0.1:42000' }]);
});

test('reverifyRemoteOriginChange: handles guards, invalid URLs, same-origin path changes, and unsupported/non-unlisted targets', async () => {
  const localSession = createRemoteSession({ sourceKind: 'local' });
  const { host: localHost } = createHost(localSession);
  assert.equal(await reverifyRemoteOriginChange(localHost, localSession, 'http://127.0.0.1:41002/'), true);

  const detachingSession = createRemoteSession({ detaching: true });
  const { host: detachingHost } = createHost(detachingSession);
  assert.equal(await reverifyRemoteOriginChange(detachingHost, detachingSession, 'http://127.0.0.1:41002/'), false);

  const stoppedSession = createRemoteSession();
  const { host: stoppedHost } = createHost(stoppedSession, { stopped: true });
  assert.equal(await reverifyRemoteOriginChange(stoppedHost, stoppedSession, 'http://127.0.0.1:41002/'), false);

  const replacedSession = createRemoteSession();
  const { host: replacedHost } = createHost(replacedSession);
  replacedHost.pages.set(replacedSession.targetId, createRemoteSession({ targetId: replacedSession.targetId }));
  assert.equal(await reverifyRemoteOriginChange(replacedHost, replacedSession, 'http://127.0.0.1:41002/'), false);

  for (const badUrl of ['not-a-valid-url', 'data:text/html,hello', 'https://evil.example/app']) {
    const s = createRemoteSession();
    const { host, calls } = createHost(s);
    assert.equal(await reverifyRemoteOriginChange(host, s, badUrl), false, badUrl);
    assert.deepEqual(calls.detached, ['target-remote-1']);
    assert.equal(host.pages.has('target-remote-1'), false);
  }

  const sameOriginSession = createRemoteSession();
  const { host: sameOriginHost, calls: sameOriginCalls } = createHost(sameOriginSession);
  assert.equal(
    await reverifyRemoteOriginChange(sameOriginHost, sameOriginSession, 'http://127.0.0.1:41001/settings'),
    true,
  );
  assert.equal(sameOriginSession.url, 'http://127.0.0.1:41001/settings');
  assert.equal(sameOriginCalls.contextCleared.length, 0);

  const noEndpointSession = createRemoteSession();
  const { host: noEndpointHost, calls: noEndpointCalls } = createHost(noEndpointSession, { endpoint: undefined });
  assert.equal(await reverifyRemoteOriginChange(noEndpointHost, noEndpointSession, 'http://127.0.0.1:41002/'), false);
  assert.deepEqual(noEndpointCalls.detached, ['target-remote-1']);

  const oldVerSession = createRemoteSession();
  const { host: oldVerHost, calls: oldVerCalls } = createHost(oldVerSession, {
    endpoint: { appVersion: '2.30.0', pid: 4321, port: 9222, host: '127.0.0.1' },
  });
  assert.equal(await reverifyRemoteOriginChange(oldVerHost, oldVerSession, 'http://127.0.0.1:41002/'), false);
  assert.deepEqual(oldVerCalls.detached, ['target-remote-1']);

  for (const serviceKind of ['local', 'foreign']) {
    const s = createRemoteSession();
    const { host, calls } = createHost(s, {
      inspectPageState: async () => serviceKind,
    });
    assert.equal(await reverifyRemoteOriginChange(host, s, 'http://127.0.0.1:41002/'), false, serviceKind);
    assert.deepEqual(calls.detached, ['target-remote-1']);
    assert.equal(host.pages.has('target-remote-1'), false);
  }
});

test('reverifyRemoteOriginChange: handles concurrent abort, pending/rejected status, observeOnly, and full re-registration', async () => {
  const abortSession = createRemoteSession();
  let hostRef = null;
  const { host: abortHost, calls: abortCalls } = createHost(abortSession, {
    verifyRemoteWindow: async () => {
      hostRef.pages.delete(abortSession.targetId);
      return makeProcessVerification();
    },
  });
  hostRef = abortHost;
  assert.equal(await reverifyRemoteOriginChange(abortHost, abortSession, 'http://127.0.0.1:41002/'), false);
  assert.equal(abortCalls.docRegistered.length, 0);

  const pendingSession = createRemoteSession();
  const { host: pendingHost, calls: pendingCalls } = createHost(pendingSession, {
    verifyRemoteWindow: async () => ({ status: 'pending', reason: 'bridge_not_ready' }),
  });
  assert.equal(await reverifyRemoteOriginChange(pendingHost, pendingSession, 'http://127.0.0.1:41002/'), false);
  assert.deepEqual(pendingCalls.detached, ['target-remote-1']);
  assert.deepEqual(pendingCalls.scheduledSync, [500]);

  const rejectedSession = createRemoteSession();
  const { host: rejectedHost, calls: rejectedCalls } = createHost(rejectedSession, {
    verifyRemoteWindow: async () => ({ status: 'rejected', reason: 'not_remote' }),
  });
  assert.equal(await reverifyRemoteOriginChange(rejectedHost, rejectedSession, 'http://127.0.0.1:41002/'), false);
  assert.deepEqual(rejectedCalls.detached, ['target-remote-1']);
  assert.deepEqual(rejectedCalls.scheduledSync, []);

  const observeSession = createRemoteSession();
  const {
    host: observeHost,
    calls: observeCalls,
    remoteRegistry: observeReg,
  } = createHost(observeSession, {
    isObserveOnly: () => true,
    verifyRemoteWindow: async () => makeProcessVerification({ hostLabel: '   ' }),
  });
  assert.equal(await reverifyRemoteOriginChange(observeHost, observeSession, 'http://127.0.0.1:41003/settings'), true);
  assert.equal(observeSession.verifiedOrigin, 'http://127.0.0.1:41003');
  assert.equal(observeSession.hostLabel, '   ');
  assert.equal(observeReg.upserted.length, 1);
  assert.equal(observeCalls.docRegistered.length, 0);

  const activeSession = createRemoteSession();
  const {
    host: activeHost,
    calls: activeCalls,
    remoteRegistry: activeReg,
  } = createHost(activeSession, {
    isObserveOnly: () => false,
    verifyRemoteWindow: async () => makeProcessVerification(),
  });
  assert.equal(await reverifyRemoteOriginChange(activeHost, activeSession, 'http://127.0.0.1:41004/feeds'), true);
  assert.equal(activeSession.url, 'http://127.0.0.1:41004/feeds');
  assert.equal(activeSession.verifiedOrigin, 'http://127.0.0.1:41004');
  assert.equal(activeSession.remoteKey, 'ssh-key-new');
  assert.equal(activeSession.hostLabel, 'dev-node.internal');
  assert.equal(activeSession.machineId, 'machine-new');
  assert.ok(activeSession.environmentId);
  assert.ok(activeSession.rpcClient);
  assert.equal(activeReg.upserted.length, 1);
  assert.deepEqual(activeCalls.docRegistered, ['target-remote-1']);

  const rpcUnbound = await activeSession.rpcClient.getAllCascadeTrajectories();
  assert.equal(rpcUnbound.ok, false);
  assert.equal(rpcUnbound.reason, 'context_unavailable');
});

test('enforceRemoteBundleCorroboration: rejects mismatched, null, or malformed frame origins and forwards expectedOrigin on match', async () => {
  const processOnly = makeProcessVerification({ verifiedBy: 'process' });
  const expectedOrigin = 'http://127.0.0.1:41002';

  for (const frameUrl of ['http://127.0.0.1:49999/hijack', 'data:text/html,hi', 'not-a-url']) {
    let isolatedWorldCalled = false;
    let bundleCalled = false;
    const cdp = {
      send: async (method) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: frameUrl } } };
        if (method === 'Page.createIsolatedWorld') {
          isolatedWorldCalled = true;
          return { executionContextId: 77 };
        }
        return {};
      },
      evaluate: async () => null,
    };
    const session = createRemoteSession({ cdp });
    const { host } = createHost(session, {
      verifyRemoteBundle: async () => {
        bundleCalled = true;
        return true;
      },
    });
    const res = await enforceRemoteBundleCorroboration(host, processOnly, cdp, '2.41.1', expectedOrigin);
    assert.deepEqual(res, { status: 'pending', reason: 'bridge_not_ready' }, frameUrl);
    assert.equal(isolatedWorldCalled, false, `must not create isolated world for ${frameUrl}`);
    assert.equal(bundleCalled, false, `must not verify bundle for ${frameUrl}`);
  }

  let observedExpectedOrigin;
  const cdpMatch = {
    send: async (method) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'f1', url: 'http://127.0.0.1:41002/workspace' } } };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 79 };
      return {};
    },
    evaluate: async () => null,
  };
  const matchSession = createRemoteSession({ cdp: cdpMatch });
  const { host: matchHost } = createHost(matchSession, {
    verifyRemoteBundle: async (_cdp, _ctxId, _appVer, origin) => {
      observedExpectedOrigin = origin;
      return true;
    },
  });
  const ok = await enforceRemoteBundleCorroboration(matchHost, processOnly, cdpMatch, '2.41.1', expectedOrigin);
  assert.equal(ok, processOnly);
  assert.equal(observedExpectedOrigin, expectedOrigin);
});

test('reverifyRemoteOriginChange: rejects frame-tree origin drift (TOCTOU) and forwards nextOrigin to bundle corroboration', async () => {
  const createCorroboratingHost = (session, verifyRemoteBundle) => {
    const base = createHost(session, { verifyRemoteBundle });
    let invoked = false;
    Object.defineProperty(base.host, 'verifyRemoteWindow', {
      configurable: true,
      enumerable: true,
      get() {
        if (invoked) return undefined;
        return async () => {
          invoked = true;
          return makeProcessVerification();
        };
      },
    });
    return base;
  };

  let driftedBundleCalled = false;
  const driftedSession = createRemoteSession({
    cdp: {
      send: async (method) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'frame-drift', url: 'http://127.0.0.1:49999/other-remote' } } };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 91 };
        return {};
      },
      evaluate: async () => null,
    },
  });
  const { host: driftedHost, calls: driftedCalls } = createCorroboratingHost(driftedSession, async () => {
    driftedBundleCalled = true;
    return true;
  });

  const driftedOk = await reverifyRemoteOriginChange(driftedHost, driftedSession, 'http://127.0.0.1:41005/feeds');
  assert.equal(driftedOk, false);
  assert.equal(driftedBundleCalled, false);
  assert.equal(driftedSession.verifiedOrigin, undefined);
  assert.deepEqual(driftedCalls.detached, ['target-remote-1']);
  assert.deepEqual(driftedCalls.scheduledSync, [500]);
  assert.equal(driftedHost.pages.has('target-remote-1'), false);

  let corroboratedOrigin;
  const alignedSession = createRemoteSession({
    cdp: {
      send: async (method) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'frame-ok', url: 'http://127.0.0.1:41006/feeds' } } };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 92 };
        return {};
      },
      evaluate: async () => null,
    },
  });
  const { host: alignedHost, calls: alignedCalls } = createCorroboratingHost(
    alignedSession,
    async (_cdp, _ctxId, _appVer, origin) => {
      corroboratedOrigin = origin;
      return true;
    },
  );

  const alignedOk = await reverifyRemoteOriginChange(alignedHost, alignedSession, 'http://127.0.0.1:41006/feeds');
  assert.equal(alignedOk, true);
  assert.equal(corroboratedOrigin, 'http://127.0.0.1:41006');
  assert.equal(alignedSession.verifiedOrigin, 'http://127.0.0.1:41006');
  assert.deepEqual(alignedCalls.docRegistered, ['target-remote-1']);
});
