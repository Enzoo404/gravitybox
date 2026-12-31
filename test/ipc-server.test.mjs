import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createIpcServer, prepareIpcTransport } from '../dist/bootstrap/ipc-server.js';
import { createWindowsIpcSession, ipcSessionPath, resolveIpcEndpoint } from '../dist/platform/ipc.js';
import { waitFor } from './helpers/async.mjs';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sendRawIpc(endpoint, rawPayload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const client = createConnection(endpoint);
    let data = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`IPC response timeout after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    client.setEncoding('utf8');
    client.on('data', (chunk) => {
      data += chunk;
    });
    client.once('error', (err) => finish(err));
    const parseAndFinish = () => {
      try {
        finish(null, JSON.parse(data.trim()));
      } catch (err) {
        finish(new Error(`Invalid JSON response: ${JSON.stringify(data)} (${err.message})`));
      }
    };
    client.once('end', parseAndFinish);
    client.once('close', () => {
      if (!settled) parseAndFinish();
    });
    client.once('connect', () => {
      if (!client.destroyed && !settled) client.write(rawPayload);
    });
  });
}

function sendJsonIpc(endpoint, obj) {
  return sendRawIpc(endpoint, `${JSON.stringify(obj)}\n`);
}

function createMockIpcContext(overrides = {}) {
  let tasksCancelled = 0;
  let writeChainWaits = 0;
  let pauseCalls = 0;
  let explicitTranslation = true;
  let lastHistoryImpl = async () => [{ id: 'snap-1' }];

  const ctx = {
    channel: 'stable',
    target: { label: 'Antigravity', supportsAccountSwitch: true },
    ipcMetrics: { statusRequests: 0, taskPayloadReplies: 0 },
    tasks: {
      list: () => [],
      cancel: () => {
        tasksCancelled += 1;
        return true;
      },
    },
    usageManager: {
      cancelRead: () => true,
    },
    controller: {
      snapshot: () => ({ running: true, translationEnabled: explicitTranslation }),
      pause: async () => {
        pauseCalls += 1;
      },
      restore: async () => {
        pauseCalls += 1;
      },
    },
    setExplicitTranslationPreference: (value) => {
      explicitTranslation = value;
    },
    saveRuntimePreferences: async () => {},
    awaitWriteChain: async () => {
      writeChainWaits += 1;
    },
    getCacheMaintenance: async () => ({
      history: () => lastHistoryImpl(),
    }),
    onStopRequested: async () => {},
    ...overrides,
  };

  return {
    ctx,
    stats: () => ({ tasksCancelled, writeChainWaits, pauseCalls, explicitTranslation }),
    setHistoryImpl: (fn) => {
      lastHistoryImpl = fn;
    },
  };
}

async function startTestIpcServer(
  t,
  { withWindowsSession = false, isStoppingRef = { value: false }, ctxOverrides = {} } = {},
) {
  const stateDir = await mkdtemp(join(tmpdir(), 'gb-s-'));
  const endpoint = resolveIpcEndpoint(stateDir);
  const windowsIpcSession = withWindowsSession ? createWindowsIpcSession(stateDir) : null;
  const transport = {
    socketPath: endpoint,
    windowsIpcSession,
    cleanupIpc: async () => {},
  };
  const mock = createMockIpcContext(ctxOverrides);
  const handle = createIpcServer({
    stateDir,
    transport,
    ipcCtx: mock.ctx,
    isStopping: () => {
      isStoppingRef.checks = (isStoppingRef.checks ?? 0) + 1;
      return isStoppingRef.value;
    },
  });

  // FIFO t.after: close server first, then remove stateDir
  t.after(async () => {
    await new Promise((resolve) => handle.server.close(() => resolve()));
    await handle.awaitCommandChain();
  });
  t.after(() => rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  await handle.listen();
  return { stateDir, endpoint, windowsIpcSession, handle, mock };
}

test('bootstrap/ipc-server: framing, trailing bytes, malformed JSON, request size limit, and id/requestId echo', async (t) => {
  const { endpoint } = await startTestIpcServer(t);

  // Valid ping with id, requestId, and trailing bytes after newline (ignored once handled)
  const pong = await sendRawIpc(
    endpoint,
    `${JSON.stringify({ id: 7, requestId: 'req-abc', command: 'ping' })}\n{"command":"ignored"}\n`,
  );
  assert.equal(pong.ok, true);
  assert.equal(pong.id, 7);
  assert.equal(pong.requestId, 'req-abc');
  assert.equal(pong.pid, process.pid);

  // Malformed JSON, JSON array, JSON null
  const malformed = await sendRawIpc(endpoint, '{not-valid-json\n');
  assert.equal(malformed.ok, false);
  assert.ok(malformed.error);

  const arrayPayload = await sendRawIpc(endpoint, '[1,2,3]\n');
  assert.equal(arrayPayload.ok, false);

  const nullPayload = await sendRawIpc(endpoint, 'null\n');
  assert.equal(nullPayload.ok, false);

  // Request exceeding 4_000_000 bytes is rejected immediately without waiting for newline
  const huge = await sendRawIpc(endpoint, 'x'.repeat(4_000_050));
  assert.equal(huge.ok, false);
  assert.ok(huge.error);
});

test('bootstrap/ipc-server: windowsIpcSession enforces authToken and persists ipc-session.json on listen', async (t) => {
  const { stateDir, endpoint, windowsIpcSession } = await startTestIpcServer(t, { withWindowsSession: true });
  assert.ok(windowsIpcSession);
  assert.equal(existsSync(ipcSessionPath(stateDir)), true);

  // Missing or invalid authToken is rejected
  const noAuth = await sendJsonIpc(endpoint, { command: 'ping' });
  assert.equal(noAuth.ok, false);

  const badAuth = await sendJsonIpc(endpoint, { command: 'ping', authToken: '0'.repeat(64) });
  assert.equal(badAuth.ok, false);

  // Correct authToken succeeds
  const okAuth = await sendJsonIpc(endpoint, { command: 'ping', authToken: windowsIpcSession.authToken });
  assert.equal(okAuth.ok, true);
  assert.equal(okAuth.pid, process.pid);
});

test('bootstrap/ipc-server: idempotencyKey validation, replay, conflict, and persistence; write commands and stopping guards', async (t) => {
  const isStoppingRef = { value: false };
  const langGate = createDeferred();
  let langEntered = createDeferred();

  const { stateDir, endpoint, mock } = await startTestIpcServer(t, {
    isStoppingRef,
    ctxOverrides: {
      controller: {
        snapshot: () => ({ running: true, hudEnabled: true }),
      },
    },
  });

  // Invalid idempotencyKey (>256 chars)
  const badKey = await sendJsonIpc(endpoint, { command: 'ping', idempotencyKey: 'k'.repeat(257) });
  assert.equal(badKey.ok, false);

  // Valid idempotencyKey replays identical payload and rejects conflicting payload
  const r1 = await sendJsonIpc(endpoint, { command: 'ping', idempotencyKey: 'idem-ping-1' });
  assert.equal(r1.ok, true);
  const r2 = await sendJsonIpc(endpoint, { command: 'ping', idempotencyKey: 'idem-ping-1' });
  assert.equal(r2.ok, true);
  assert.equal(r2.pid, r1.pid);

  const conflict = await sendJsonIpc(endpoint, { command: 'task_list', idempotencyKey: 'idem-ping-1' });
  assert.equal(conflict.ok, false);

  // Persistable command with idempotencyKey writes cache file on success and records fail on error
  const persistFail = await sendJsonIpc(endpoint, {
    command: 'language_set',
    language: 'en',
    idempotencyKey: 'idem-lang-fail',
  });
  assert.equal(persistFail.ok, false);

  mock.ctx.applyLocalePreference = async () => {};
  const persistOk = await sendJsonIpc(endpoint, {
    command: 'language_set',
    language: 'en',
    idempotencyKey: 'idem-lang-ok',
  });
  assert.equal(persistOk.ok, true);

  // Unknown write command returns error
  const unknownCmd = await sendJsonIpc(endpoint, { command: 'nonexistent_command_xyz' });
  assert.equal(unknownCmd.ok, false);

  // Queue a slow write command + a second queued write that sees isStopping=true
  mock.ctx.applyLocalePreference = async () => {
    langEntered.resolve();
    await langGate.promise;
  };
  const slowWritePromise = sendJsonIpc(endpoint, { command: 'language_set', language: 'zh-Hans' });
  await langEntered.promise;

  // Queue another write behind it, then wait deterministically until the server checks isStopping() and enqueues it into commandChain
  const checksBeforeQueued = isStoppingRef.checks ?? 0;
  const queuedSecond = sendJsonIpc(endpoint, { command: 'language_set', language: 'en' });
  await waitFor(
    () => (isStoppingRef.checks ?? 0) > checksBeforeQueued,
    { timeoutMs: 2000, intervalMs: 5, label: 'queued write entering commandChain' },
  );
  isStoppingRef.value = true;

  // Immediate rejection when isStopping is already true for non-stop commands
  const immediateRejected = await sendJsonIpc(endpoint, { command: 'ping' });
  assert.equal(immediateRejected.ok, false);

  // Release first write; queuedSecond should see isStopping() inside commandChain and fail gracefully
  langGate.resolve();
  const slowRes = await slowWritePromise;
  assert.equal(slowRes.ok, true);
  assert.equal(slowRes.status?.running, true);
  assert.equal(mock.stats().writeChainWaits, 2);

  const secondRes = await queuedSecond;
  assert.equal(secondRes.ok, false);

  // stop command bypasses both isStopping guards, cancels tasks, and enters shutdown cleanup
  let shutdownCleanupCalled = false;
  mock.ctx.runShutdownCleanup = async () => {
    shutdownCleanupCalled = true;
    throw new Error('stop-intercepted-before-exit');
  };
  const stopRes = await sendJsonIpc(endpoint, { command: 'stop' });
  assert.equal(stopRes.ok, false);
  assert.match(stopRes.error, /stop-intercepted-before-exit/);
  assert.equal(shutdownCleanupCalled, true);
  assert.equal(mock.stats().tasksCancelled >= 1, true);

  // Verify persistable idempotency cache was written inside sandbox
  const cachePath = join(stateDir, 'ipc-idempotency-cache.json');
  assert.equal(existsSync(cachePath), true);
  const persistedCache = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.ok(persistedCache);
});

test('bootstrap/ipc-server: 16-concurrent-read backpressure, error sanitization, and client early disconnect abort', async (t) => {
  const { endpoint, mock } = await startTestIpcServer(t);

  const gate = createDeferred();
  let entered = 0;
  const all16Entered = createDeferred();
  mock.setHistoryImpl(async () => {
    entered += 1;
    if (entered === 16) all16Entered.resolve();
    await gate.promise;
    return [{ id: 'ok' }];
  });

  // Launch 16 concurrent read requests
  const inFlight = Array.from({ length: 16 }, () => sendJsonIpc(endpoint, { command: 'maintenance_history' }));
  await all16Entered.promise;

  // 17th concurrent read must be rejected immediately with too_many_requests
  const rejected17th = await sendJsonIpc(endpoint, { command: 'maintenance_history' });
  assert.equal(rejected17th.ok, false);
  assert.ok(rejected17th.error);

  // Release all 16 and confirm they succeed and free all slots
  gate.resolve();
  const responses = await Promise.all(inFlight);
  assert.equal(
    responses.every((r) => r.ok === true),
    true,
  );

  // Read error path frees slot and sanitizes error message
  mock.setHistoryImpl(async () => {
    throw new Error('simulated history failure');
  });
  const errRes = await sendJsonIpc(endpoint, { command: 'maintenance_history' });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error, /simulated history failure/);

  // Client disconnects before async read completes: server survives without crashing
  const slowGate = createDeferred();
  const readStarted = createDeferred();
  mock.setHistoryImpl(async () => {
    readStarted.resolve();
    await slowGate.promise;
    return [];
  });
  const abruptClient = createConnection(endpoint);
  await new Promise((resolve, reject) => {
    abruptClient.once('error', reject);
    abruptClient.once('connect', () => {
      abruptClient.write(`${JSON.stringify({ command: 'maintenance_history' })}\n`);
      resolve();
    });
  });
  await readStarted.promise;
  const closed = new Promise((resolve) => abruptClient.once('close', resolve));
  abruptClient.destroy();
  slowGate.resolve();
  await closed;

  // Server still healthy after abrupt client disconnect
  const afterRes = await sendJsonIpc(endpoint, { command: 'ping' });
  assert.equal(afterRes.ok, true);
});

test('bootstrap/ipc-server: prepareIpcTransport prepares endpoint and cleanupIpc removes it cleanly', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'gb-tr-'));
  t.after(() => rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const transport = await prepareIpcTransport(stateDir);
  assert.ok(transport.socketPath.length > 0);
  await transport.cleanupIpc();
});

test('BIH-04: lightweight status/account_list bypass full 16-slot heavy read pool & insights_poster_svg forwards ctx.signal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bih04-'));
  let ipcServer = null;
  t.after(async () => {
    if (ipcServer) {
      ipcServer.server.closeAllConnections?.();
      await new Promise((resolve) => ipcServer.server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const sockPath = resolveIpcEndpoint(dir);

  const releaseHolders = [];
  let posterSignalSeen = false;
  const mockIpcCtx = {
    ipcMetrics: { statusRequests: 0, taskPayloadReplies: 0 },
    syncAutoQuotaRefreshTimers: () => {},
    syncActiveAccountToUsageManager: async () => {},
    syncRemoteTargetStateAndMaybeTriggerSync: () => {},
    refreshRemoteSessionsSnapshot: async () => [],
    buildUnifiedEnvironmentSnapshot: () => ({
      remoteSessions: [],
      environments: [],
      environmentsRevision: 1,
      remoteSyncRevision: 0,
      focusedEnvironmentId: 'local',
    }),
    environmentRegistry: {
      instanceId: 'env-1',
      matchesStatusRevision: () => false,
    },
    getSwitchService: async () => ({ recoveryInfo: async () => ({ available: false }) }),
    getAccountSyncedAt: () => Date.now(),
    hasLocalOAuthClientConfigured: () => false,
    projectAccountForIpcNormalized: (x) => x,
    controller: {
      snapshot: () => ({ running: true, state: 'ready', hudEnabled: true }),
      getRemoteSessionsSnapshot: () => [],
    },
    accountsManager: {
      loadIndex: async () => ({ current_account_id: 'a1', accounts: [{ id: 'a1', email: 'test@example.com' }] }),
      listAccounts: async () => ({ revision: '1', accounts: [{ id: 'a1', email: 'test@example.com' }] }),
      getAccount: async (id) => ({ id, email: 'test@example.com' }),
      detectCurrentAntigravityEmail: async () => null,
      getAccountQuotaOverview: () => ({ fiveHourRemaining: 100, subscriptionTier: 'pro' }),
    },
    probeLiveCached: async () => null,
    toRemoteQuotaCandidates: () => [],
    usageManager: {
      getPricingRevision: () => '1',
      setKnownAccounts: () => {},
      setCurrentAccountContext: () => {},
      getInsightsSummary: async (opts) => {
        if (opts && opts.signal instanceof AbortSignal) posterSignalSeen = true;
        return new Promise((resolve) => {
          releaseHolders.push(() => resolve({ ok: true }));
        });
      },
    },
    tasks: { cancel: () => {}, list: () => [], revision: 1 },
    awaitWriteChain: async () => {},
    stateDir: dir,
    channel: 'stable',
    target: { appPath: '/Applications/Antigravity.app', label: 'Antigravity', supportsAccountSwitch: true },
  };

  ipcServer = createIpcServer({
    stateDir: dir,
    transport: { socketPath: sockPath, windowsIpcSession: null, cleanupIpc: async () => {} },
    ipcCtx: mockIpcCtx,
    isStopping: () => false,
  });
  await ipcServer.listen();

  const sendIpc = (payload, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const conn = createConnection(sockPath);
      let buf = '';
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.destroy();
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
      conn.on('connect', () => {
        if (!conn.destroyed && !settled) conn.write(`${JSON.stringify(payload)}\n`);
      });
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
      });
      conn.on('end', () => {
        if (settled) return;
        const trimmed = buf.trim();
        if (!trimmed) {
          finish(new Error('IPC connection closed without response'));
          return;
        }
        try {
          finish(null, JSON.parse(trimmed));
        } catch (err) {
          finish(err);
        }
      });
      conn.on('close', () => {
        if (!settled) finish(new Error('IPC connection closed before response'));
      });
      conn.on('error', (err) => finish(err));
    });

  // Occupy all 16 heavy read slots
  const heavy = [];
  for (let i = 0; i < 16; i++) {
    heavy.push(
      sendIpc({
        id: `h-${i}`,
        command: 'insights_summary',
        range: '30d',
        force: false,
        accountId: 'all',
        environmentId: 'all',
      }),
    );
  }
  for (let w = 0; w < 50 && releaseHolders.length < 16; w++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(releaseHolders.length, 16);

  // Lightweight status & account_list must still succeed immediately via fast lane
  const [statusRes, listRes] = await Promise.all([
    sendIpc({ id: 'fast-status', command: 'status', includeAccounts: false }),
    sendIpc({ id: 'fast-list', command: 'account_list' }),
  ]);
  assert.equal(statusRes.ok, true);
  assert.equal(listRes.ok, true);

  while (releaseHolders.length > 0) releaseHolders.pop()();
  await Promise.all(heavy);

  // Verify insights_poster_svg forwards ctx.signal
  posterSignalSeen = false;
  const posterConn = createConnection(sockPath);
  posterConn.on('connect', () => {
    posterConn.write(
      `${JSON.stringify({ id: 'p-1', command: 'insights_poster_svg', kind: 'card', cardId: 'dev_profile' })}\n`,
    );
  });
  for (let w = 0; w < 50 && releaseHolders.length < 1; w++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  posterConn.destroy();
  while (releaseHolders.length > 0) releaseHolders.pop()();
  assert.equal(posterSignalSeen, true);
});
