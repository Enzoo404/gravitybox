import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bt } from '../dist/i18n.js';
import { request, sendIpcRequestToEndpoint } from '../dist/ipc/client.js';
import { isNamedPipe, resolveIpcEndpoint, Win32HelperError } from '../dist/platform/index.js';

async function withMockIpcServer(t, onConnection) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-client-'));
  const endpoint = resolveIpcEndpoint(dir);
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    onConnection(socket);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(endpoint, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  // FIFO cleanup: destroy lingering sockets and close server before removing temp directory
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise((resolveClose) => server.close(() => resolveClose()));
  });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return { dir, endpoint };
}

test('sendIpcRequestToEndpoint decodes multi-chunk UTF-8 payloads split mid-character', async (t) => {
  const expectedText = '中文多字节边界校验-🚀-覆盖率报告';
  const { endpoint } = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => {
      const payload = Buffer.from(`${JSON.stringify({ ok: true, text: expectedText })}\n`, 'utf8');
      // Split across 1-byte and 3-byte slices to bisect multi-byte UTF-8 code points
      const mid = payload.indexOf(Buffer.from('中', 'utf8')) + 1;
      socket.write(payload.subarray(0, mid));
      setTimeout(() => {
        socket.write(payload.subarray(mid, mid + 4));
        setTimeout(() => socket.write(payload.subarray(mid + 4)), 5);
      }, 5);
    });
  });

  const res = await sendIpcRequestToEndpoint(endpoint, { command: 'status' }, 3000);
  assert.deepEqual(res, { ok: true, text: expectedText });
});

test('sendIpcRequestToEndpoint enforces timeout, 4MB limit, invalid JSON, end-without-newline, and disconnect errors', async (t) => {
  // 1) Timeout
  const timeoutSrv = await withMockIpcServer(t, () => {
    // Intentionally never reply
  });
  await assert.rejects(sendIpcRequestToEndpoint(timeoutSrv.endpoint, { command: 'status' }, 40), {
    message: bt('main.request_timeout'),
  });

  // 2) Response exceeds 4_000_000 bytes
  const bigSrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => {
      const chunk = Buffer.alloc(1_100_000, 0x61);
      for (let i = 0; i < 4; i++) {
        if (!socket.destroyed) socket.write(chunk);
      }
    });
  });
  await assert.rejects(sendIpcRequestToEndpoint(bigSrv.endpoint, { command: 'status' }, 3000), {
    message: bt('main.response_too_large'),
  });

  // 3) Invalid JSON followed by newline
  const badJsonNlSrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => socket.end('{not-json}\n'));
  });
  await assert.rejects(sendIpcRequestToEndpoint(badJsonNlSrv.endpoint, { command: 'status' }, 3000), {
    message: bt('main.response_invalid_format'),
  });

  // 4) Valid JSON terminated by EOF without trailing newline
  const eofValidSrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => socket.end(JSON.stringify({ ok: true, eof: true })));
  });
  const eofRes = await sendIpcRequestToEndpoint(eofValidSrv.endpoint, { command: 'status' }, 3000);
  assert.deepEqual(eofRes, { ok: true, eof: true });

  // 5) Empty and malformed EOF responses
  const eofEmptySrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => socket.end('   '));
  });
  await assert.rejects(sendIpcRequestToEndpoint(eofEmptySrv.endpoint, { command: 'status' }, 3000), {
    message: bt('main.response_invalid_format'),
  });

  const eofMalformedSrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => socket.end('{broken'));
  });
  await assert.rejects(sendIpcRequestToEndpoint(eofMalformedSrv.endpoint, { command: 'status' }, 3000), {
    message: bt('main.response_invalid_format'),
  });

  // 6) Immediate destroy without payload -> close/end rejects cleanly
  const resetSrv = await withMockIpcServer(t, (socket) => {
    socket.once('data', () => socket.destroy());
  });
  await assert.rejects(
    sendIpcRequestToEndpoint(resetSrv.endpoint, { command: 'status' }, 3000),
    (err) =>
      err instanceof Error &&
      (err.message === bt('main.assistant_not_running') || err.message === bt('main.response_invalid_format')),
  );

  // 7) Non-existent socket endpoint -> error maps to assistant_not_running
  const missingDir = await mkdtemp(join(tmpdir(), 'gb-ipc-missing-'));
  t.after(() => rm(missingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  await assert.rejects(sendIpcRequestToEndpoint(resolveIpcEndpoint(missingDir), { command: 'status' }, 1000), {
    message: bt('main.assistant_not_running'),
  });
});

test('request maps missing target, Named Pipe errors, invalid JSON, and command timeout tiers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-req-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

  // 1) Missing target -> assistant_not_running
  await assert.rejects(
    request('status', {
      stateDir: dir,
      platform: 'darwin',
      resolveClientIpcTargetImpl: async () => null,
    }),
    { message: bt('main.assistant_not_running') },
  );

  // 2) Named Pipe missing session -> socket_mismatch
  const pipeName = '\\\\.\\pipe\\gravitybox-test-ipc-client';
  await assert.rejects(
    request('status', {
      stateDir: dir,
      platform: 'win32',
      resolveClientIpcTargetImpl: async () => ({ endpoint: pipeName, authToken: 'tok-1' }),
    }),
    { message: bt('main.socket_mismatch') },
  );

  // 3) Named Pipe Win32HelperError mappings & passthrough
  const codeCases = [
    ['PIPE_NOT_FOUND', bt('main.assistant_not_running')],
    ['PIPE_IDENTITY_MISMATCH', bt('main.socket_mismatch')],
    ['HELPER_NOT_FOUND', bt('main.socket_mismatch')],
    ['PIPE_TIMEOUT', bt('main.request_timeout')],
    ['HELPER_TIMEOUT', bt('main.request_timeout')],
    ['RESPONSE_TOO_LARGE', bt('main.response_too_large')],
    ['HELPER_OUTPUT_TOO_LARGE', bt('main.response_too_large')],
  ];
  for (const [code, expectedMsg] of codeCases) {
    await assert.rejects(
      request('status', {
        stateDir: dir,
        platform: 'win32',
        resolveClientIpcTargetImpl: async () => ({
          endpoint: pipeName,
          authToken: 'tok-1',
          session: { pid: 1234, pipeName, authToken: 'tok-1' },
        }),
        sendAuthenticatedPipeRequestImpl: async () => {
          throw new Win32HelperError(code, `simulated ${code}`);
        },
      }),
      { message: expectedMsg },
    );
  }

  // Unmapped Win32HelperError rethrows unchanged
  await assert.rejects(
    request('status', {
      stateDir: dir,
      platform: 'win32',
      resolveClientIpcTargetImpl: async () => ({
        endpoint: pipeName,
        authToken: 'tok-1',
        session: { pid: 1234, pipeName, authToken: 'tok-1' },
      }),
      sendAuthenticatedPipeRequestImpl: async () => {
        throw new Win32HelperError('UNEXPECTED_ERR', 'raw helper error');
      },
    }),
    (err) => err instanceof Win32HelperError && err.code === 'UNEXPECTED_ERR',
  );

  // 4) Named Pipe invalid JSON response -> response_invalid_format
  await assert.rejects(
    request('status', {
      stateDir: dir,
      platform: 'win32',
      resolveClientIpcTargetImpl: async () => ({
        endpoint: pipeName,
        authToken: 'tok-1',
        session: { pid: 1234, pipeName, authToken: 'tok-1' },
      }),
      sendAuthenticatedPipeRequestImpl: async () => '{bad-json',
    }),
    { message: bt('main.response_invalid_format') },
  );

  // 5) Timeout tiers & transport delegation (8s short command vs 120s long command)
  const seenCalls = [];
  if (isNamedPipe(resolveIpcEndpoint(dir))) {
    const shortRes = await request('ping', {
      stateDir: dir,
      platform: 'win32',
      resolveClientIpcTargetImpl: async () => ({
        endpoint: pipeName,
        session: { pid: 1234, pipeName, authToken: 't2' },
      }),
      sendAuthenticatedPipeRequestImpl: async (opts) => {
        seenCalls.push({ payload: opts.requestPayload, timeoutMs: opts.timeoutMs });
        return JSON.stringify({ ok: true, pong: true });
      },
    });
    const longRes = await request('usage_summary', {
      stateDir: dir,
      platform: 'win32',
      resolveClientIpcTargetImpl: async () => ({
        endpoint: pipeName,
        authToken: 't2',
        session: { pid: 1234, pipeName, authToken: 't2' },
      }),
      sendAuthenticatedPipeRequestImpl: async (opts) => {
        seenCalls.push({ payload: opts.requestPayload, timeoutMs: opts.timeoutMs });
        return JSON.stringify({ ok: true });
      },
    });
    assert.deepEqual(shortRes, { ok: true, pong: true });
    assert.deepEqual(longRes, { ok: true });
  } else {
    const udsMock = await withMockIpcServer(t, () => {});
    const udsResShort = await request('ping', {
      stateDir: dir,
      platform: 'darwin',
      resolveClientIpcTargetImpl: async () => ({ endpoint: udsMock.endpoint }),
      sendIpcRequestToEndpointImpl: async (ep, payload, timeoutMs) => {
        seenCalls.push({ ep, payload, timeoutMs });
        return { ok: true, pong: true };
      },
    });
    const udsResLong = await request('usage_summary', {
      stateDir: dir,
      platform: 'darwin',
      resolveClientIpcTargetImpl: async () => ({ endpoint: udsMock.endpoint, authToken: 't2' }),
      sendIpcRequestToEndpointImpl: async (ep, payload, timeoutMs) => {
        seenCalls.push({ ep, payload, timeoutMs });
        return { ok: true };
      },
    });
    assert.deepEqual(udsResShort, { ok: true, pong: true });
    assert.deepEqual(udsResLong, { ok: true });
  }
  assert.equal(seenCalls[0].timeoutMs, 8000);
  assert.deepEqual(seenCalls[0].payload, { command: 'ping' });
  assert.equal(seenCalls[1].timeoutMs, 120000);
  assert.deepEqual(seenCalls[1].payload, { command: 'usage_summary', authToken: 't2' });
});

test('sendBackendRpc 在对端提前 EOF 且无换行符时立即 fail-fast，不挂起超时', async (t) => {
  const { sendBackendRpc } = await import('./test-ipc.mjs');
  const { cleanupIpcSession, createWindowsIpcSession, isWindows, writeIpcSession } = await import(
    '../dist/platform/index.js'
  );
  const { createServer } = await import('node:net');

  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-eof-'));
  const winSession = isWindows() ? createWindowsIpcSession(dir, process.pid) : null;
  const endpoint = winSession ? winSession.pipeName : resolveIpcEndpoint(dir);
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write('{"partial":true');
      socket.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  if (winSession) await writeIpcSession(dir, winSession);
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (winSession) await cleanupIpcSession(dir, process.pid);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const startedAt = Date.now();
  await assert.rejects(
    sendBackendRpc(dir, { command: 'status' }, { timeoutMs: 5000 }),
    /closed before newline response/i,
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2000, `EOF 应立即失败，实际耗时 ${elapsedMs}ms`);
});

{
  const sendCliIpcRequest = request;
test('P1-04: Windows Node CLI 走 sendAuthenticatedPipeRequest 单句柄通道，不走第二次 createConnection', async () => {
  const pipeCalls = [];
  let endpointCalls = 0;
  const fakeSession = {
    schema: 1,
    pipeName: '\\\\.\\pipe\\gravitybox-0123456789abcdef-fedcba9876543210',
    authToken: 'a'.repeat(64),
    pid: 4242,
    createdAt: new Date().toISOString(),
  };

  const reply = await sendCliIpcRequest('status', {
    platform: 'win32',
    stateDir: '/tmp/fake-win-state',
    resolveClientIpcTargetImpl: async (_dir, opts) => {
      assert.equal(opts?.deferPipeVerification, true, 'Windows 单句柄路径应跳过前置独立 verifyPipeServer 连接');
      return {
        endpoint: fakeSession.pipeName,
        authToken: fakeSession.authToken,
        session: fakeSession,
      };
    },
    sendAuthenticatedPipeRequestImpl: async opts => {
      pipeCalls.push(opts);
      return JSON.stringify({ ok: true, mode: 'connected' });
    },
    sendIpcRequestToEndpointImpl: async () => {
      endpointCalls += 1;
      return { ok: false };
    },
  });

  assert.equal(reply.ok, true);
  assert.equal(pipeCalls.length, 1);
  assert.equal(endpointCalls, 0);
  assert.equal(pipeCalls[0].pipeName, fakeSession.pipeName);
  assert.equal(pipeCalls[0].expectedPid, 4242);
  assert.equal(pipeCalls[0].expectedExe, 'node.exe');
  assert.equal(pipeCalls[0].requestPayload.authToken, fakeSession.authToken);

  // PIPE_IDENTITY_MISMATCH 必须映射为 socket_mismatch 拒绝
  await assert.rejects(
    () =>
      sendCliIpcRequest('status', {
        platform: 'win32',
        stateDir: '/tmp/fake-win-state',
        resolveClientIpcTargetImpl: async () => ({
          endpoint: fakeSession.pipeName,
          authToken: fakeSession.authToken,
          session: fakeSession,
        }),
        sendAuthenticatedPipeRequestImpl: async () => {
          throw new Win32HelperError('PIPE_IDENTITY_MISMATCH', 'pid mismatch');
        },
      }),
    /异常|不匹配|mismatch/i,
  );
});
}
