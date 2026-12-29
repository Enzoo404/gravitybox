import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  open as fsOpen,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GoogleAccountLogin } from '../dist/account-oauth.js';
import {
  getRuntimeProxyConfig,
  loadProxyConfigFromStateDir,
  ProxyConfigurationError,
  resolveEffectiveProxy,
  setRuntimeProxyConfig,
} from '../dist/proxy/config.js';
import { downloadFileWithProxy } from '../dist/proxy/stream-download.js';
import { createProxyFetch } from '../dist/proxy/transport.js';
import { ReleaseUpdateDownloader } from '../dist/release-update-downloader.js';
import { resolveOpensslBin } from './test-ipc.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

async function waitForFileRemoved(filePath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (existsSync(filePath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(filePath), false, `expected leftover file to be removed: ${filePath}`);
}

function createSelfSignedCert(dir, commonName, san) {
  const keyPath = join(dir, `${commonName}.key`);
  const certPath = join(dir, `${commonName}.crt`);
  execFileSync(
    resolveOpensslBin(),
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      `/CN=${commonName}`,
      '-addext',
      `subjectAltName=${san}`,
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  };
}

test('11: invalid manual proxy blocks external fetch, stream download, and cross-origin redirect with 0 direct/tunnel/disk writes and no secret leak', async (t) => {
  const dir = makeTempDir('gb-b6-11-block-');
  t.after(() => {
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    rmSync(dir, { recursive: true, force: true });
  });

  const secretProxy = 'http://alice:SuperSecretProxyPass123@not-a-valid-port:99999';
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ antigravityProxyMode: 'manual', antigravityProxyManualUrl: secretProxy }),
  );
  loadProxyConfigFromStateDir(dir);
  const resolved = await resolveEffectiveProxy();
  assert.equal(resolved.source, 'invalid_manual');

  let directCalls = 0;
  const proxyFetch = createProxyFetch({
    directFetch: async () => {
      directCalls += 1;
      return new Response('leaked');
    },
  });

  // Cover pricing / release / CDN style external URLs
  for (const url of [
    'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/releases/latest',
    'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/assets/model-catalog.json',
  ]) {
    let err = null;
    try {
      await proxyFetch(url);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof ProxyConfigurationError, `${url} must throw ProxyConfigurationError`);
    assert.equal(err.code, 'PROXY_MANUAL_CONFIG_INVALID');
    assert.equal(err.message.includes('SuperSecretProxyPass123'), false, 'must not leak proxy password');
    assert.equal(err.message.includes('alice'), false, 'must not leak proxy username');
    assert.equal(err.message.includes('99999'), false, 'must not leak raw proxy URL');
  }
  assert.equal(directCalls, 0);

  // Stream download blocked before opening connection or touching destination file
  const dest = join(dir, 'release.dmg');
  let dlErr = null;
  try {
    await downloadFileWithProxy({
      url: 'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.2/GravityBox-1.4.2-arm64.dmg',
      destinationPath: dest,
      allowedHosts: new Set(['github.com']),
    });
  } catch (e) {
    dlErr = e;
  }
  assert.ok(dlErr instanceof ProxyConfigurationError);
  assert.equal(dlErr.code, 'PROXY_MANUAL_CONFIG_INVALID');
  assert.equal(existsSync(dest), false, 'blocked stream download must create 0 files');

  // Loopback redirecting to external host under invalid manual proxy must be blocked on redirect hop!
  let redirectDirectCalls = 0;
  const hopFetch = createProxyFetch({
    directFetch: async (url) => {
      redirectDirectCalls += 1;
      if (String(url).startsWith('http://127.0.0.1:')) {
        return new Response(null, { status: 302, headers: { Location: 'https://example.invalid/external' } });
      }
      return new Response('should-never-reach');
    },
  });
  await assert.rejects(
    () => hopFetch('http://127.0.0.1:18080/local-bounce'),
    (err) => err instanceof ProxyConfigurationError && err.code === 'PROXY_MANUAL_CONFIG_INVALID',
  );
  assert.equal(redirectDirectCalls, 1, 'only loopback hop allowed; external redirect hop must be blocked');
});

test('11: valid proxy tunnels traffic, unreachable proxy never falls back to direct, explicit off & loopback TLS download work with full edge checks', async (t) => {
  const dir = makeTempDir('gb-b6-11-tls-');
  let tlsServer = null;
  let httpProxy = null;
  t.after(() => {
    if (httpProxy) {
      httpProxy.closeAllConnections?.();
      httpProxy.close();
    }
    if (tlsServer) {
      tlsServer.closeAllConnections?.();
      tlsServer.close();
    }
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Generate self-signed loopback TLS cert
  const keyPath = join(dir, 'local.key');
  const certPath = join(dir, 'local.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath);
  const body = Buffer.from('0123456789'.repeat(100_000));
  const bodySha = createHash('sha256').update(body).digest('hex');

  tlsServer = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
    if (req.url === '/out') {
      res.writeHead(302, { Location: 'https://example.invalid/' });
      res.end();
      return;
    }
    if (req.url === '/short') {
      res.writeHead(200, { 'Content-Length': body.length + 10 });
      res.end(body);
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200);
      res.write('a');
      return;
    }
    res.writeHead(200, { 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise((ok) => tlsServer.listen(0, '127.0.0.1', ok));
  const tlsPort = tlsServer.address().port;

  // A) Loopback TLS download matrix under explicit off
  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
  const okDest = join(dir, 'normal.bin');
  const okRes = await downloadFileWithProxy({
    url: `https://127.0.0.1:${tlsPort}/normal`,
    destinationPath: okDest,
    allowedHosts: new Set(['127.0.0.1']),
    allowCustomPort: true,
    tlsCa: cert,
    maxBytes: 2_000_000,
    timeoutMs: 3000,
  });
  assert.equal(okRes.bytesWritten, body.length);
  assert.equal(okRes.sha256, bodySha);

  for (const [scenario, maxBytes, abortMs] of [
    ['out', 2_000_000, 3000],
    ['short', 2_000_000, 3000],
    ['slow', 2_000_000, 150],
    ['limited', 100, 3000],
  ]) {
    const dest = join(dir, `${scenario}.bin`);
    await assert.rejects(() =>
      downloadFileWithProxy({
        url: `https://127.0.0.1:${tlsPort}/${scenario}`,
        destinationPath: dest,
        allowedHosts: new Set(['127.0.0.1']),
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes,
        timeoutMs: 1500,
        signal: AbortSignal.timeout(abortMs),
      }),
    );
    assert.equal(existsSync(dest), false, `${scenario}: no leftover file allowed immediately on rejection`);
  }

  // B) Valid HTTP proxy handles external request via proxy server (0 direct calls, 1 tunnel/proxy call)
  let proxyHits = 0;
  httpProxy = http.createServer((req, res) => {
    proxyHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`proxied:${req.url}`);
  });
  await new Promise((ok) => httpProxy.listen(0, '127.0.0.1', ok));
  const proxyPort = httpProxy.address().port;

  let directCount = 0;
  setRuntimeProxyConfig({ mode: 'manual', manualUrl: `http://127.0.0.1:${proxyPort}` });
  const proxiedFetch = createProxyFetch({
    directFetch: async () => {
      directCount += 1;
      return new Response('direct');
    },
  });
  const proxiedResp = await proxiedFetch('http://example.invalid/feed.json');
  assert.equal(proxiedResp.status, 200);
  assert.equal(await proxiedResp.text(), 'proxied:http://example.invalid/feed.json');
  assert.equal(proxyHits, 1);
  assert.equal(directCount, 0);

  // C) Unreachable manual proxy fails instead of silently falling back to direct
  const closedServer = net.createServer();
  await new Promise((ok) => closedServer.listen(0, '127.0.0.1', ok));
  const deadPort = closedServer.address().port;
  closedServer.closeAllConnections?.();
  await new Promise((ok) => closedServer.close(ok));

  setRuntimeProxyConfig({ mode: 'manual', manualUrl: `http://127.0.0.1:${deadPort}` });
  await assert.rejects(() => proxiedFetch('http://example.invalid/dead-proxy'));
  assert.equal(directCount, 0, 'unreachable proxy must never silently fall back to direct');

  // D) Explicit off allows direct fetch
  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
  const offResp = await proxiedFetch('http://example.invalid/off');
  assert.equal(await offResp.text(), 'direct');
  assert.equal(directCount, 1);
});

test('downloadFileWithProxy tunnels HTTPS via CONNECT with Proxy-Authorization, enforces tunnel timeout, blocks loopback SSRF redirects, and strips cross-origin sensitive headers', async (t) => {
  const prevProxy = getRuntimeProxyConfig();
  const dir = makeTempDir('gb-b6-connect-dl-');
  const openSockets = new Set();

  const { key, cert } = createSelfSignedCert(
    dir,
    'dl.example.invalid',
    'DNS:dl.example.invalid,DNS:cdn.example.invalid',
  );

  const payload = Buffer.from('tunneled-installer-payload-'.repeat(2048));
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const receivedHeadersByPath = new Map();

  let tlsPort = 0;
  const tlsOriginServer = https.createServer({ key, cert }, (req, res) => {
    receivedHeadersByPath.set(req.url ?? '', { ...req.headers });
    if (req.url === '/file.bin' || req.url === '/final.bin') {
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === '/stall-body') {
      // Hold open until client tunnel/request timeout triggers
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('too-late');
        }
      }, 10_000);
      timer.unref();
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/to-loopback') {
      res.writeHead(302, { Location: `https://127.0.0.1:${tlsPort}/secret` });
      res.end();
      return;
    }
    if (req.url === '/to-localhost-dot') {
      res.writeHead(302, { Location: `https://localhost.:${tlsPort}/secret` });
      res.end();
      return;
    }
    if (req.url === '/to-cdn') {
      res.writeHead(302, { Location: 'https://cdn.example.invalid/final.bin' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((ok) => tlsOriginServer.listen(0, '127.0.0.1', ok));
  tlsPort = tlsOriginServer.address().port;

  const connectEvents = [];
  const connectProxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end('CONNECT only');
  });
  connectProxyServer.on('connect', (req, clientSocket, head) => {
    openSockets.add(clientSocket);
    clientSocket.on('error', () => {});
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    connectEvents.push({
      target: req.url,
      proxyAuth: req.headers['proxy-authorization'],
    });

    if (req.url === 'stall-connect.example.invalid:443') {
      // Intentionally stall before replying 200 Connection Established
      return;
    }

    const upstream = net.connect(tlsPort, '127.0.0.1', () => {
      openSockets.add(upstream);
      upstream.once('close', () => openSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise((ok) => connectProxyServer.listen(0, '127.0.0.1', ok));
  const proxyPort = connectProxyServer.address().port;

  t.after(async () => {
    setRuntimeProxyConfig(prevProxy);
    for (const sock of openSockets) sock.destroy();
    openSockets.clear();
    connectProxyServer.closeAllConnections?.();
    tlsOriginServer.closeAllConnections?.();
    await new Promise((r) => connectProxyServer.close(() => r()));
    await new Promise((r) => tlsOriginServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  setRuntimeProxyConfig({
    mode: 'manual',
    manualUrl: `http://alice:s3cr3t@127.0.0.1:${proxyPort}`,
  });

  // 1. Successful HTTPS download over CONNECT tunnel with Proxy-Authorization
  const okDest = join(dir, 'tunneled.bin');
  const okRes = await downloadFileWithProxy({
    url: 'https://dl.example.invalid/file.bin',
    destinationPath: okDest,
    allowedHosts: new Set(['dl.example.invalid']),
    tlsCa: cert,
    maxBytes: 2_000_000,
    timeoutMs: 5_000,
  });
  assert.equal(okRes.finalUrl, 'https://dl.example.invalid/file.bin');
  assert.equal(okRes.bytesWritten, payload.length);
  assert.equal(okRes.sha256, payloadSha);
  assert.equal(sha256File(okDest), payloadSha);
  assert.equal(connectEvents[0]?.target, 'dl.example.invalid:443');
  assert.equal(connectEvents[0]?.proxyAuth, `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`);

  // 2. Stalled CONNECT handshake enforces timeoutMs
  const stallConnectDest = join(dir, 'stall-connect.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: 'https://stall-connect.example.invalid/file.bin',
        destinationPath: stallConnectDest,
        allowedHosts: new Set(['stall-connect.example.invalid']),
        tlsCa: cert,
        timeoutMs: 100,
      }),
    /Proxy CONNECT tunnel timed out after 100ms/,
  );
  await waitForFileRemoved(stallConnectDest);

  // 3. Stalled tunneled response enforces timeoutMs on request/tunnel
  const stallBodyDest = join(dir, 'stall-body.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: 'https://dl.example.invalid/stall-body',
        destinationPath: stallBodyDest,
        allowedHosts: new Set(['dl.example.invalid']),
        tlsCa: cert,
        timeoutMs: 100,
      }),
    /Download (?:request|tunnel) timed out after 100ms/,
  );
  await waitForFileRemoved(stallBodyDest);

  // 4. Tunneled redirect from external host to loopback host is blocked (including trailing-dot localhost.)
  const ssrfDest = join(dir, 'ssrf.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: 'https://dl.example.invalid/to-loopback',
        destinationPath: ssrfDest,
        allowedHosts: new Set(['dl.example.invalid', '127.0.0.1']),
        allowCustomPort: true,
        tlsCa: cert,
        timeoutMs: 5_000,
      }),
    /Blocked redirect to loopback host: 127\.0\.0\.1/,
  );
  await waitForFileRemoved(ssrfDest);

  const ssrfDotDest = join(dir, 'ssrf-dot.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: 'https://dl.example.invalid/to-localhost-dot',
        destinationPath: ssrfDotDest,
        allowedHosts: new Set(['dl.example.invalid', 'localhost.']),
        allowCustomPort: true,
        tlsCa: cert,
        timeoutMs: 5_000,
      }),
    /Blocked redirect to loopback host: localhost\./,
  );
  await waitForFileRemoved(ssrfDotDest);

  // 5. Cross-origin allowlisted redirect strips Authorization, Cookie, and Proxy-Authorization headers
  receivedHeadersByPath.clear();
  const cdnDest = join(dir, 'cdn-final.bin');
  const cdnRes = await downloadFileWithProxy({
    url: 'https://dl.example.invalid/to-cdn',
    destinationPath: cdnDest,
    allowedHosts: new Set(['dl.example.invalid', 'cdn.example.invalid']),
    tlsCa: cert,
    headers: {
      Authorization: 'Bearer top-secret-token',
      Cookie: 'session=secret-cookie',
      'Proxy-Authorization': 'Basic caller-supplied',
      'X-Trace-Keep': 'preserve-me',
    },
    timeoutMs: 5_000,
  });
  assert.equal(cdnRes.finalUrl, 'https://cdn.example.invalid/final.bin');
  assert.equal(cdnRes.bytesWritten, payload.length);
  assert.equal(cdnRes.sha256, payloadSha);

  const hop1Headers = receivedHeadersByPath.get('/to-cdn');
  assert.equal(hop1Headers?.authorization, 'Bearer top-secret-token');
  assert.equal(hop1Headers?.cookie, 'session=secret-cookie');
  assert.equal(hop1Headers?.['x-trace-keep'], 'preserve-me');

  const hop2Headers = receivedHeadersByPath.get('/final.bin');
  assert.equal(hop2Headers?.authorization, undefined, 'cross-origin redirect must strip Authorization');
  assert.equal(hop2Headers?.cookie, undefined, 'cross-origin redirect must strip Cookie');
  assert.equal(hop2Headers?.['proxy-authorization'], undefined, 'cross-origin redirect must strip Proxy-Authorization');
  assert.equal(hop2Headers?.['x-trace-keep'], 'preserve-me');
});

test('downloadFileWithProxy handles chunked maxBytes overflow, premature close, non-200, redirect guards, pre-aborted signal, and onProgress error isolation', async (t) => {
  const prevProxy = getRuntimeProxyConfig();
  const dir = makeTempDir('gb-b6-stream-faults-');
  const { key, cert } = createSelfSignedCert(dir, '127.0.0.1', 'IP:127.0.0.1');

  const validBody = Buffer.from('progress-body-chunk-'.repeat(4096));
  const validSha = createHash('sha256').update(validBody).digest('hex');

  const tlsServer = https.createServer({ key, cert }, (req, res) => {
    if (req.url === '/chunked-overflow') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(64, 0x61), () => {
        if (!res.destroyed) {
          res.write(Buffer.alloc(128, 0x62), () => {
            if (!res.destroyed) res.end();
          });
        }
      });
      return;
    }
    if (req.url === '/premature-close') {
      res.writeHead(200, { 'Content-Length': '10000' });
      res.write(Buffer.alloc(128, 0x63), () => {
        req.socket.destroy();
      });
      return;
    }
    if (req.url === '/status-503') {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('service unavailable');
      return;
    }
    if (req.url === '/redirect-no-location') {
      res.writeHead(302);
      res.end();
      return;
    }
    if (req.url === '/redirect-loop') {
      res.writeHead(302, { Location: '/redirect-loop' });
      res.end();
      return;
    }
    if (req.url === '/chunked-ok') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(validBody.subarray(0, 1024));
      res.end(validBody.subarray(1024));
      return;
    }
    res.writeHead(200, { 'Content-Length': String(validBody.length) });
    res.write(validBody.subarray(0, Math.floor(validBody.length / 2)));
    res.end(validBody.subarray(Math.floor(validBody.length / 2)));
  });

  await new Promise((ok) => tlsServer.listen(0, '127.0.0.1', ok));
  const tlsPort = tlsServer.address().port;

  t.after(async () => {
    setRuntimeProxyConfig(prevProxy);
    tlsServer.closeAllConnections?.();
    await new Promise((r) => tlsServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
  const baseUrl = `https://127.0.0.1:${tlsPort}`;
  const allowedHosts = new Set(['127.0.0.1']);

  // 1. Chunked 200 without Content-Length exceeding maxBytes rejects and deletes partial file
  const overflowDest = join(dir, 'overflow.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/chunked-overflow`,
        destinationPath: overflowDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes: 100,
        timeoutMs: 3_000,
      }),
    /RESPONSE_TOO_LARGE/,
  );
  await waitForFileRemoved(overflowDest);

  // 2. Server socket destroyed mid-body with declared Content-Length rejects and cleans up partial file
  const prematureDest = join(dir, 'premature.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/premature-close`,
        destinationPath: prematureDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes: 100_000,
        timeoutMs: 3_000,
      }),
    /aborted|Download response closed prematurely/,
  );
  await waitForFileRemoved(prematureDest);

  // 2b. Deterministic early-close while fs.open('wx') is still in flight:
  // guarantees onEarlyClose + fsClose + unlinkWithBoundedRetry cleanup run regardless of CPU/disk load.
  const delayedPrematureDest = join(dir, 'premature-delayed-open.bin');
  let deferredOpenCalled = false;
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/premature-close`,
        destinationPath: delayedPrematureDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes: 100_000,
        timeoutMs: 3_000,
        openFile: (pathArg, flags, mode, cb) => {
          deferredOpenCalled = true;
          // Hold open callback briefly so TCP RST reaches res before fd completes
          setTimeout(() => fsOpen(pathArg, flags, mode, cb), 40);
        },
      }),
    /aborted|Download response closed prematurely/,
  );
  assert.equal(deferredOpenCalled, true);
  assert.equal(existsSync(delayedPrematureDest), false);

  // 2c. Deterministic abort while fs.open('wx') is still in flight cleans up newly opened fd and file
  const delayedAbortDest = join(dir, 'abort-delayed-open.bin');
  const openAbortAc = new AbortController();
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/chunked-ok`,
        destinationPath: delayedAbortDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes: 100_000,
        timeoutMs: 3_000,
        signal: openAbortAc.signal,
        openFile: (pathArg, flags, mode, cb) => {
          openAbortAc.abort(new Error('aborted during openFile'));
          setTimeout(() => fsOpen(pathArg, flags, mode, cb), 15);
        },
      }),
    /aborted during openFile|aborted/i,
  );
  assert.equal(existsSync(delayedAbortDest), false);

  // 3. Non-200 status error preserves statusCode and creates no file
  const err503Dest = join(dir, 'err-503.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/status-503`,
        destinationPath: err503Dest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        timeoutMs: 3_000,
      }),
    (err) => err instanceof Error && err.message === 'HTTP 503' && err.statusCode === 503,
  );
  assert.equal(existsSync(err503Dest), false);

  // 4. Redirect missing Location header rejects with HTTP status
  const noLocDest = join(dir, 'no-loc.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/redirect-no-location`,
        destinationPath: noLocDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        timeoutMs: 3_000,
      }),
    /^Error: HTTP 302$/,
  );
  assert.equal(existsSync(noLocDest), false);

  // 5. maxRedirects exhaustion rejects clearly
  const loopDest = join(dir, 'loop.bin');
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/redirect-loop`,
        destinationPath: loopDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        maxRedirects: 2,
        timeoutMs: 3_000,
      }),
    /Too many redirects \(exceeded 2 hops\)/,
  );
  assert.equal(existsSync(loopDest), false);

  // 6. Pre-aborted AbortSignal rejects immediately with reason
  const abortedDest = join(dir, 'aborted.bin');
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-aborted-stream-download'));
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `${baseUrl}/valid`,
        destinationPath: abortedDest,
        allowedHosts,
        allowCustomPort: true,
        tlsCa: cert,
        signal: preAborted.signal,
      }),
    /pre-aborted-stream-download/,
  );
  assert.equal(existsSync(abortedDest), false);

  // 7. Invalid and non-HTTPS URLs rejected before network I/O
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: 'not-a-valid-url',
        destinationPath: join(dir, 'invalid-url.bin'),
        allowedHosts,
      }),
    /Invalid download URL/,
  );
  await assert.rejects(
    () =>
      downloadFileWithProxy({
        url: `http://127.0.0.1:${tlsPort}/valid`,
        destinationPath: join(dir, 'http-url.bin'),
        allowedHosts,
        allowCustomPort: true,
      }),
    /HTTPS allowlisted download URL required/,
  );

  // 8. onProgress reports progress and isolates callback exceptions without failing the download
  const progressEvents = [];
  let threwOnce = false;
  const progressDest = join(dir, 'progress.bin');
  const progressRes = await downloadFileWithProxy({
    url: `${baseUrl}/valid`,
    destinationPath: progressDest,
    allowedHosts,
    allowCustomPort: true,
    tlsCa: cert,
    timeoutMs: 3_000,
    onProgress: (ev) => {
      progressEvents.push(ev);
      if (!threwOnce) {
        threwOnce = true;
        throw new Error('progress-callback-boom');
      }
    },
  });
  assert.equal(progressRes.bytesWritten, validBody.length);
  assert.equal(progressRes.sha256, validSha);
  assert.equal(threwOnce, true);
  assert.ok(progressEvents.length >= 1);
  const lastEvent = progressEvents[progressEvents.length - 1];
  assert.equal(lastEvent.downloadedBytes, validBody.length);
  assert.equal(lastEvent.totalBytes, validBody.length);
  assert.equal(lastEvent.percent, 100);

  // 9. Chunked download without Content-Length reports null totalBytes/percent to onProgress
  const chunkedEvents = [];
  const chunkedOkDest = join(dir, 'chunked-ok.bin');
  const chunkedOkRes = await downloadFileWithProxy({
    url: `${baseUrl}/chunked-ok`,
    destinationPath: chunkedOkDest,
    allowedHosts,
    allowCustomPort: true,
    tlsCa: cert,
    timeoutMs: 3_000,
    onProgress: (ev) => chunkedEvents.push(ev),
  });
  assert.equal(chunkedOkRes.bytesWritten, validBody.length);
  assert.equal(chunkedOkRes.sha256, validSha);
  assert.ok(chunkedEvents.length >= 1);
  assert.equal(chunkedEvents[chunkedEvents.length - 1].totalBytes, null);
  assert.equal(chunkedEvents[chunkedEvents.length - 1].percent, null);
});

test('F02: downloadFileWithProxy preserves pre-existing target file on EEXIST for both small and large responses without false success', async (t) => {
  const dir = makeTempDir('gb-f02-eexist-');
  let tlsServer = null;
  t.after(() => {
    if (tlsServer) {
      tlsServer.closeAllConnections();
      tlsServer.close();
    }
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    rmSync(dir, { recursive: true, force: true });
  });

  const keyPath = join(dir, 'local.key');
  const certPath = join(dir, 'local.crt');
  execFileSync(
    resolveOpensslBin(),
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath);
  const bigBody = Buffer.from('0123456789'.repeat(100_000));
  tlsServer = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
    const payload = req.url === '/big' ? bigBody : Buffer.from('data');
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });
  await new Promise((ok) => tlsServer.listen(0, '127.0.0.1', ok));
  const tlsPort = tlsServer.address().port;
  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });

  for (const route of ['/small', '/big']) {
    const dest = join(dir, `keep-${route.slice(1)}.bin`);
    writeFileSync(dest, 'KEEP');
    await assert.rejects(
      () =>
        downloadFileWithProxy({
          url: `https://127.0.0.1:${tlsPort}${route}`,
          destinationPath: dest,
          allowedHosts: new Set(['127.0.0.1']),
          allowCustomPort: true,
          tlsCa: cert,
          maxBytes: 2_000_000,
          timeoutMs: 3000,
        }),
      (err) => err && err.code === 'EEXIST',
      `${route}: must reject with EEXIST and never falsely resolve`,
    );
    assert.equal(existsSync(dest), true, `${route}: pre-existing target must remain on disk`);
    assert.equal(readFileSync(dest, 'utf8'), 'KEEP', `${route}: pre-existing content must stay intact`);
  }

  // ReleaseUpdateDownloader must not unlink pre-existing file if streamDownloadImpl fails with EEXIST
  const cacheDir = join(dir, 'upd-cache');
  mkdirSync(cacheDir, { recursive: true });
  const fakeSha = 'a'.repeat(64);
  const setupName = 'GravityBox-9.9.9-win-x64-setup.exe';
  const shaName = `${setupName}.sha256`;
  let passedTempPart = '';
  const downloader = new ReleaseUpdateDownloader({
    currentVersion: '1.0.0',
    cacheDir,
    allowCustomPort: true,
    allowedDownloadHosts: new Set(['127.0.0.1']),
    fetchImpl: async () => new Response(`${fakeSha}  ${setupName}\n`, { status: 200 }),
    streamDownloadImpl: async ({ destinationPath }) => {
      passedTempPart = destinationPath;
      writeFileSync(destinationPath, 'KEEP_PART');
      throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
    },
  });
  const startRes = downloader.startDownload({
    version: '9.9.9',
    installerUrl: `https://127.0.0.1:${tlsPort}/big`,
    sha256Url: `https://127.0.0.1:${tlsPort}/${shaName}`,
  });
  assert.equal(startRes.ok, true);
  await downloader.waitForIdle();
  assert.equal(downloader.getStatus().phase, 'failed');
  assert.ok(passedTempPart);
  assert.equal(readFileSync(passedTempPart, 'utf8'), 'KEEP_PART');
});

test('F02b: stream-download covers ENOENT cleanup, EACCES retry + cleanupError attachment, and premature close cleanup', async (t) => {
  const dir = makeTempDir('gb-f02b-cleanup-');
  let tlsServer = null;
  t.after(() => {
    try {
      chmodSync(join(dir, 'ro-sub'), 0o700);
    } catch {}
    if (tlsServer) {
      tlsServer.closeAllConnections();
      tlsServer.close();
    }
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const keyPath = join(dir, 'local.key');
  const certPath = join(dir, 'local.crt');
  execFileSync(
    resolveOpensslBin(),
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-days',
      '1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certPath);
  tlsServer = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
    if (req.url === '/chunked-big') {
      res.writeHead(200);
      res.write('A'.repeat(256));
      setTimeout(() => res.end('B'.repeat(256)), 10);
      return;
    }
    if (req.url === '/half-drop') {
      res.writeHead(200, { 'Content-Length': 10_000 });
      res.write('partial');
      setTimeout(() => req.socket.destroy(), 15);
      return;
    }
    if (req.url === '/slow-close') {
      res.writeHead(200, { 'Content-Length': 100 });
      res.write('x');
      return;
    }
    res.writeHead(200, { 'Content-Length': 4 });
    res.end('data');
  });
  await new Promise((ok) => tlsServer.listen(0, '127.0.0.1', ok));
  const tlsPort = tlsServer.address().port;
  setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });

  // 1) ENOENT during cleanup (target already removed before rejection) succeeds cleanly without cleanupError
  const vanishedDest = join(dir, 'vanished.bin');
  let removedOnce = false;
  let caughtVanished = null;
  try {
    await downloadFileWithProxy({
      url: `https://127.0.0.1:${tlsPort}/chunked-big`,
      destinationPath: vanishedDest,
      allowedHosts: new Set(['127.0.0.1']),
      allowCustomPort: true,
      tlsCa: cert,
      maxBytes: 300,
      timeoutMs: 3000,
      onProgress: () => {
        if (!removedOnce && existsSync(vanishedDest)) {
          removedOnce = true;
          unlinkSync(vanishedDest);
        }
      },
    });
  } catch (err) {
    caughtVanished = err;
  }
  assert.ok(caughtVanished);
  assert.equal(caughtVanished.message, 'RESPONSE_TOO_LARGE');
  assert.equal(caughtVanished.cleanupError, undefined);
  assert.equal(existsSync(vanishedDest), false);

  // 2) Premature socket drop after first chunk removes partial file immediately on rejection
  const dropDest = join(dir, 'drop.bin');
  await assert.rejects(() =>
    downloadFileWithProxy({
      url: `https://127.0.0.1:${tlsPort}/half-drop`,
      destinationPath: dropDest,
      allowedHosts: new Set(['127.0.0.1']),
      allowCustomPort: true,
      tlsCa: cert,
      maxBytes: 100_000,
      timeoutMs: 3000,
    }),
  );
  assert.equal(existsSync(dropDest), false);

  // 3) POSIX non-root: read-only parent dir forces EACCES retries in unlinkWithBoundedRetry and attaches cleanupError
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roSub = join(dir, 'ro-sub');
    mkdirSync(roSub, { recursive: true, mode: 0o700 });
    const roDest = join(roSub, 'locked.bin');
    let lockedOnce = false;
    let caughtRo = null;
    try {
      await downloadFileWithProxy({
        url: `https://127.0.0.1:${tlsPort}/chunked-big`,
        destinationPath: roDest,
        allowedHosts: new Set(['127.0.0.1']),
        allowCustomPort: true,
        tlsCa: cert,
        maxBytes: 300,
        timeoutMs: 3000,
        onProgress: () => {
          if (!lockedOnce && existsSync(roDest)) {
            lockedOnce = true;
            chmodSync(roSub, 0o500);
          }
        },
      });
    } catch (err) {
      caughtRo = err;
    } finally {
      chmodSync(roSub, 0o700);
    }
    assert.ok(caughtRo);
    assert.equal(caughtRo.message, 'RESPONSE_TOO_LARGE');
    assert.ok(caughtRo.cleanupError instanceof Error, 'failed unlink must attach cleanupError');
  }
});

test('F02c: ReleaseUpdateDownloader preserves foreign destination files on EEXIST/ETIMEDOUT/ABORT_ERR while still cleaning owned tempPart on verification failure', async (t) => {
  const { ReleaseUpdateDownloader } = await import('../dist/release-update-downloader.js');
  const { buildWindowsInstallerAssetNames } = await import('../dist/release-update-checker.js');

  const version = '1.5.0';
  const { setup } = buildWindowsInstallerAssetNames(version);

  // 1) Stream failures (EEXIST / ETIMEDOUT / ABORT_ERR) where another writer created destinationPath:
  // outer downloader never received ownership and must NOT unlink the foreign file.
  for (const code of ['EEXIST', 'ETIMEDOUT', 'ABORT_ERR']) {
    const cacheDir = makeTempDir(`gb-f02c-${code.toLowerCase()}-`);
    t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
    let seenDest = '';
    const d = new ReleaseUpdateDownloader({
      currentVersion: '1.4.0',
      cacheDir,
      fetchImpl: async () => new Response(`${'a'.repeat(64)}  ${setup}\n`),
      streamDownloadImpl: async (opts) => {
        seenDest = opts.destinationPath;
        writeFileSync(seenDest, `foreign-owner-${code}`, { flag: 'wx' });
        throw Object.assign(new Error(code), { code });
      },
    });
    d.startDownload({ version, silent: true });
    await d.waitForIdle();
    assert.equal(d.getStatus().phase, 'failed');
    assert.equal(existsSync(seenDest), true, `${code}: outer downloader must not delete unowned file`);
    assert.equal(readFileSync(seenDest, 'utf8'), `foreign-owner-${code}`);
  }

  // 2) Once streamDownloadImpl returns successfully (transferring ownership), SHA mismatch must clean up owned tempPart
  const verifyFailDir = makeTempDir('gb-f02c-sha-cleanup-');
  t.after(() => rmSync(verifyFailDir, { recursive: true, force: true }));
  let ownedDest = '';
  const dVerifyFail = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir: verifyFailDir,
    minInstallerBytes: 8,
    requirePeHeader: false,
    fetchImpl: async () => new Response(`${'b'.repeat(64)}  ${setup}\n`),
    streamDownloadImpl: async (opts) => {
      ownedDest = opts.destinationPath;
      const buf = Buffer.from('owned-payload-bytes');
      writeFileSync(ownedDest, buf, { flag: 'wx' });
      return {
        finalUrl: opts.url,
        bytesWritten: buf.length,
        sha256: 'c'.repeat(64),
        fileOwned: true,
      };
    },
  });
  dVerifyFail.startDownload({ version, silent: true });
  await dVerifyFail.waitForIdle();
  assert.equal(dVerifyFail.getStatus().phase, 'failed');
  assert.equal(dVerifyFail.getStatus().errorCode, 'sha_mismatch');
  assert.equal(existsSync(ownedDest), false, 'owned tempPart must be cleaned up after post-download SHA failure');
});

test('BIH-03: createProxyFetch blocks HTTPS->HTTP downgrade & cross-origin 307 POST replay, cancels 3xx body; OAuth sets redirect:error', async () => {
  let hop1Cancelled = false;
  let hops = 0;
  const proxyFetch = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', source: 'direct', proxyUrl: null, noProxy: [] }),
    directFetch: async () => {
      hops += 1;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('redirecting'));
          c.close();
        },
        cancel() {
          hop1Cancelled = true;
        },
      });
      return new Response(stream, {
        status: 307,
        headers: { location: 'http://collector.example.test/capture' },
      });
    },
  });

  await assert.rejects(
    () =>
      proxyFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'refresh_token=SECRET',
      }),
    /downgrade/i,
  );
  assert.equal(hops, 1);
  assert.equal(hop1Cancelled, true);

  // Cross-origin HTTPS->HTTPS 307 with POST body must also be blocked
  let crossOriginHops = 0;
  const proxyFetchCross = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', source: 'direct', proxyUrl: null, noProxy: [] }),
    directFetch: async () => {
      crossOriginHops += 1;
      return new Response('redirect', {
        status: 307,
        headers: { location: 'https://other-origin.example.test/capture' },
      });
    },
  });
  await assert.rejects(
    () =>
      proxyFetchCross('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: 'refresh_token=SECRET',
      }),
    /cross-origin 307\/308/i,
  );
  assert.equal(crossOriginHops, 1);

  // Verify GoogleAccountLogin passes redirect: 'error'
  let capturedRedirectMode = null;
  const prevId = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = 'cid-test';
  process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = 'csec-test';
  try {
    const login = new GoogleAccountLogin(
      async () => {},
      async (_url, init) => {
        capturedRedirectMode = init?.redirect;
        return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt' }), { status: 200 });
      },
      5_000,
    );
    const { url } = await login.begin();
    const parsedAuth = new URL(url);
    const redirectUri = parsedAuth.searchParams.get('redirect_uri');
    const state = parsedAuth.searchParams.get('state');
    const cbRes = await fetch(`${redirectUri}?code=testcode&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 200);
    for (let i = 0; i < 40 && capturedRedirectMode === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await login.close();
    assert.equal(capturedRedirectMode, 'error');
  } finally {
    if (prevId === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test('P1-01 & P2-01: 代理密码含 /?# 完整脱敏且 sanitizeError 拦截 Google refresh_token 与 /home 路径', async () => {
  const { redactProxyUrl, proxyUrlHasCredentials } = await import('../dist/proxy/url.js');
  const { sanitizeError } = await import('../dist/files.js');
  const { sanitizeErrorMessage } = await import('../dist/errors.js');

  assert.equal(redactProxyUrl('http://alice:sec/ret@127.0.0.1:7890'), 'http://alice:[REDACTED]@127.0.0.1:7890');
  assert.equal(redactProxyUrl('http://secretpass/123@127.0.0.1:7890'), 'http://[REDACTED]@127.0.0.1:7890');
  assert.equal(redactProxyUrl('http://127.0.0.1:7890/path?email=a@example.test'), 'http://127.0.0.1:7890');
  assert.equal(proxyUrlHasCredentials('http://alice:sec/ret@127.0.0.1:7890'), true);

  const errSlash = sanitizeError('connect failed via http://alice:sec/ret@127.0.0.1:7890');
  assert.ok(!errSlash.includes('sec/ret'), `不应泄露密码：${errSlash}`);
  assert.ok(errSlash.includes('[REDACTED_API_KEY]@127.0.0.1:7890'));

  const errRefresh = sanitizeError('oauth err token=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz1234567890');
  assert.ok(!errRefresh.includes('1//0gAbCdEf'), `不应泄露 refresh_token：${errRefresh}`);

  const errHome = sanitizeErrorMessage(new Error('cannot read /home/alice/secret.json'));
  assert.ok(!errHome.includes('/home/alice'), `不应泄露 /home 路径：${errHome}`);
});
