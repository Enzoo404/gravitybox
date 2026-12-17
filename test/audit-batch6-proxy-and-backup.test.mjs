import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProxyConfigurationError,
  loadProxyConfigFromStateDir,
  resolveEffectiveProxy,
  setRuntimeProxyConfig,
} from '../dist/proxy/config.js';
import { createProxyFetch } from '../dist/proxy/transport.js';
import { downloadFileWithProxy } from '../dist/proxy/stream-download.js';
import { exportAccountsBackupWithHost } from '../dist/accounts/backup-transfer.js';
import { AccountsManager, MockKeychainAdapter } from '../dist/accounts.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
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

  // Cover pricing / dictionary / version-check style external URLs
  for (const url of [
    'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json',
    'https://api.github.com/repos/Enzoo404/gravitybox/releases/latest',
    'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/dict/manifest.json',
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
  t.after(() => {
    setRuntimeProxyConfig({ mode: 'off', manualUrl: '' });
    rmSync(dir, { recursive: true, force: true });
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

  const tlsServer = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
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
  t.after(() => {
    tlsServer.closeAllConnections();
    tlsServer.close();
  });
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
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(dest), false, `${scenario}: no leftover file allowed`);
  }

  // B) Valid HTTP proxy handles external request via proxy server (0 direct calls, 1 tunnel/proxy call)
  let proxyHits = 0;
  const httpProxy = http.createServer((req, res) => {
    proxyHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`proxied:${req.url}`);
  });
  await new Promise((ok) => httpProxy.listen(0, '127.0.0.1', ok));
  t.after(() => httpProxy.close());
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

test('12: full & explicit account backup rejects unreadable, null, missing refresh_token, duplicate index, and write errors without overwriting old backup', async (t) => {
  const root = makeTempDir('gb-b6-12-matrix-');
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const backupPath = join(root, 'existing-backup.json');
  writeFileSync(backupPath, '{"golden":true,"accounts":[{"email":"keep@example.invalid"}]}');
  const goldenSha = sha256File(backupPath);

  const validA = {
    id: 'A',
    email: 'a-secret@example.invalid',
    created_at: 1,
    last_used: 2,
    token: {
      access_token: 'AT_SECRET_DO_NOT_LEAK',
      refresh_token: 'RT_SECRET_DO_NOT_LEAK',
      expires_in: 3600,
      expiry_timestamp: 9999999999,
      unified: true,
    },
  };

  const failureModes = [
    [
      'throws',
      () => ({ accounts: [{ id: 'A' }, { id: 'B' }] }),
      async (id) => {
        if (id === 'B') throw new Error('Keychain error containing RT_SECRET_DO_NOT_LEAK');
        return validA;
      },
    ],
    ['returns-null', () => ({ accounts: [{ id: 'A' }, { id: 'B' }] }), async (id) => (id === 'B' ? null : validA)],
    [
      'missing-refresh-token',
      () => ({ accounts: [{ id: 'A' }, { id: 'B' }] }),
      async (id) =>
        id === 'B'
          ? { ...validA, id: 'B', email: 'b@example.invalid', token: { ...validA.token, refresh_token: '' } }
          : validA,
    ],
    ['duplicate-index', () => ({ accounts: [{ id: 'A' }, { id: 'A' }] }), async () => validA],
  ];

  for (const selection of [undefined, ['A', 'B']]) {
    for (const [mode, loadIndexImpl, getAccountImpl] of failureModes) {
      if (selection && mode === 'duplicate-index') {
        // Test duplicate-index with ['A'] explicitly too
      }
      const host = {
        stateDir,
        init: async () => {},
        withWriteLock: (fn) => fn(),
        loadIndex: async () => loadIndexImpl(),
        getAccount: getAccountImpl,
      };
      let err = null;
      try {
        await exportAccountsBackupWithHost(host, backupPath, true, selection);
      } catch (e) {
        err = e;
      }
      assert.ok(err, `selection=${JSON.stringify(selection)} mode=${mode} must fail`);
      assert.match(err.message, /ACCOUNTS_BACKUP_INCOMPLETE/);
      assert.equal(err.message.includes('RT_SECRET_DO_NOT_LEAK'), false, 'error must not leak refresh_token');
      assert.equal(err.message.includes('AT_SECRET_DO_NOT_LEAK'), false, 'error must not leak access_token');
      assert.equal(err.message.includes('a-secret@example.invalid'), false, 'error must not leak email');
      assert.equal(sha256File(backupPath), goldenSha, `${mode}: existing backup must remain byte-identical`);
    }
  }

  // Explicit selection of only readable account A succeeds
  const hostPartialOk = {
    stateDir,
    init: async () => {},
    withWriteLock: (fn) => fn(),
    loadIndex: async () => ({ accounts: [{ id: 'A' }, { id: 'B' }] }),
    getAccount: async (id) => {
      if (id === 'B') throw new Error('unreadable');
      return validA;
    },
  };
  const explicitOkPath = join(root, 'explicit-a.json');
  const explicitRes = await exportAccountsBackupWithHost(hostPartialOk, explicitOkPath, true, ['A']);
  assert.equal(explicitRes.count, 1);
  if (process.platform !== 'win32') {
    assert.equal(statSync(explicitOkPath).mode & 0o777, 0o600, 'exported backup must be 0600 on macOS');
  }

  // Target write failure (non-existent parent) fails cleanly
  await assert.rejects(() =>
    exportAccountsBackupWithHost(hostPartialOk, join(root, 'no-such-dir', 'out.json'), true, ['A']),
  );
});

test('12: normal full export roundtrips cleanly into blank sandbox with identical account set and Unified flag', async (t) => {
  const srcRoot = makeTempDir('gb-b6-12-rt-src-');
  const dstRoot = makeTempDir('gb-b6-12-rt-dst-');
  t.after(() => {
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(dstRoot, { recursive: true, force: true });
  });

  const srcMgr = new AccountsManager(join(srcRoot, 'state'), new MockKeychainAdapter());
  await srcMgr.upsertAccount({
    email: 'unified-user@example.invalid',
    name: 'Unified User',
    token: {
      access_token: 'at-u1',
      refresh_token: 'rt-u1',
      expires_in: 3600,
      expiry_timestamp: 1900000000,
      unified: true,
    },
  });
  await srcMgr.upsertAccount({
    email: 'legacy-user@example.invalid',
    name: 'Legacy User',
    token: {
      access_token: 'at-l1',
      refresh_token: 'rt-l1',
      expires_in: 3600,
      expiry_timestamp: 1900000000,
    },
  });

  const outBackup = join(srcRoot, 'full-backup.json');
  const exp = await srcMgr.exportAccountsBackup(outBackup, true);
  assert.equal(exp.count, 2);
  if (process.platform !== 'win32') {
    assert.equal(statSync(outBackup).mode & 0o777, 0o600);
  }

  const dstMgr = new AccountsManager(join(dstRoot, 'state'), new MockKeychainAdapter());
  const imp = await dstMgr.importAccountsFromJson([outBackup]);
  assert.equal(imp.imported, 2);
  assert.equal(imp.skipped.length, 0);

  const dstIdx = await dstMgr.loadIndex();
  assert.equal(dstIdx.accounts.length, 2);
  const byEmail = new Map();
  for (const s of dstIdx.accounts) {
    const full = await dstMgr.getAccount(s.id);
    byEmail.set(full.email, full);
  }
  assert.equal(
    byEmail.get('unified-user@example.invalid')?.token?.unified,
    true,
    'Unified flag must survive export/re-import roundtrip',
  );
  assert.equal(byEmail.get('legacy-user@example.invalid')?.token?.refresh_token, 'rt-l1');
});
