import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GoogleAccountLogin } from '../dist/account-oauth.js';
import {
  clearLiveEndpointCache,
  collectLanguageServerCandidates,
  extractCsrfTokenFromCommand,
  extractCsrfTokenFromPsEnv,
  localRpcFetch,
  parseLoopbackListenPorts,
  probeLiveLanguageServerOnce,
  readAntigravityStateDb,
} from '../dist/account-probe.js';
import { groupToQuotaGroup, modelQuotaFromNormalized } from '../dist/account-quota.js';
import { targetForApp } from '../dist/application-target.js';
import { closeHttpServer } from './helpers/async.mjs';
import { createSandbox } from './helpers/sandbox.mjs';

test('account-probe: localRpcFetch HTTP success, parse error, 500 status, >4MB limit, timeout, and readAntigravityStateDb', async (t) => {
  const sandbox = await createSandbox(t, 'gb-probe-branches-');

  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, csrf: req.headers['x-codeium-csrf-token'] }));
      return;
    }
    if (req.url === '/bad-json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{broken');
      return;
    }
    if (req.url === '/fail-500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('server boom');
      return;
    }
    if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.alloc(4 * 1024 * 1024 + 1024, 0x61));
      return;
    }
    if (req.url === '/slow') {
      // Leave socket open until client timeout aborts it
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  sandbox.register(() => closeHttpServer(server));

  const okRes = await localRpcFetch('http', port, '/ok', 'csrf-demo', '{}', 1500);
  assert.deepEqual(okRes, { ok: true, csrf: 'csrf-demo' });

  await assert.rejects(() => localRpcFetch('http', port, '/bad-json', 'csrf-demo', '{}', 1500));
  await assert.rejects(() => localRpcFetch('http', port, '/fail-500', 'csrf-demo', '{}', 1500), /HTTP 500/);
  await assert.rejects(() => localRpcFetch('http', port, '/huge', 'csrf-demo', '{}', 1500));
  await assert.rejects(() => localRpcFetch('http', port, '/slow', 'csrf-demo', '{}', 260));

  // readAntigravityStateDb: missing DB, empty keys, and populated ItemTable
  const missingDb = join(sandbox.dir, 'missing.vscdb');
  assert.equal((await readAntigravityStateDb(missingDb, ['k1'])).size, 0);

  const vscdbPath = join(sandbox.dir, 'state.vscdb');
  const db = new DatabaseSync(vscdbPath);
  db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT);');
  db.prepare('INSERT INTO ItemTable VALUES(?, ?)').run('antigravity.user', 'hello');
  db.prepare('INSERT INTO ItemTable VALUES(?, ?)').run("key'quote", 'escaped-val');
  db.close();

  assert.equal((await readAntigravityStateDb(vscdbPath, [])).size, 0);
  const rows = await readAntigravityStateDb(vscdbPath, ['antigravity.user', "key'quote", 'absent']);
  assert.equal(rows.get('antigravity.user'), 'hello');
  assert.equal(rows.get("key'quote"), 'escaped-val');
  assert.equal(rows.has('absent'), false);
});

test('account-probe: probeLiveLanguageServerOnce via lsInspectImpl & execFileImpl (identityOnly, full quota, token/port helpers)', async (t) => {
  const sandbox = await createSandbox(t, 'gb-probe-ls-');
  clearLiveEndpointCache();
  sandbox.register(() => clearLiveEndpointCache());

  const appPath = '/Applications/Antigravity.app';
  const macTarget = targetForApp(appPath, sandbox.dir);
  const lsCmd = `${appPath}/Contents/Resources/bin/language_server --app_data_dir antigravity`;
  assert.equal(collectLanguageServerCandidates(`42 ${lsCmd}\nbad-line\n0 ${lsCmd}`, macTarget).length, 1);
  assert.equal(extractCsrfTokenFromCommand(`${lsCmd} --csrf_token=tok_cli`), 'tok_cli');
  assert.equal(extractCsrfTokenFromPsEnv(`${lsCmd} ANTIGRAVITY_SERVER_CSRF_TOKEN=tok_env OTHER=1`, lsCmd), 'tok_env');
  assert.equal(extractCsrfTokenFromPsEnv('', lsCmd), null);
  assert.deepEqual(
    parseLoopbackListenPorts('p42\nn127.0.0.1:43123\nn127.0.0.1:43123\nn127.0.0.1:99999\nn[::1]:80'),
    [43123],
  );

  const userStatusPayload = {
    userStatus: {
      email: 'alice@example.invalid',
      name: 'Alice',
      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Claude Sonnet 4.5',
            modelOrAlias: { model: 'claude-sonnet-4-5' },
            quotaInfo: { remainingFraction: 0.8 },
          },
        ],
      },
    },
  };
  const quotaPayload = {
    response: {
      quotaGroups: [
        {
          groupId: 'claude',
          displayName: 'Claude',
          buckets: [{ bucketId: '5h', remainingFraction: 0.8 }],
        },
      ],
    },
  };

  let quotaCalls = 0;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('GetUserStatus')) {
      return new Response(JSON.stringify(userStatusPayload), { status: 200 });
    }
    if (u.includes('RetrieveUserQuotaSummary')) {
      quotaCalls++;
      return new Response(JSON.stringify(quotaPayload), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  // 1) Windows lsInspectImpl path (skips invalid pid, wrong data dir, missing csrf, empty ports, then succeeds)
  const winApp = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity';
  const winTarget = targetForApp(winApp, sandbox.dir);
  const winExe = `${winApp}\\resources\\language_server_windows_x64.exe`;
  const winRes = await probeLiveLanguageServerOnce(
    winTarget,
    mockFetch,
    {
      identityOnly: false,
      lsInspectImpl: async () => [
        { pid: -1, exePath: winExe, cmdLine: '', csrfToken: 't', ports: [1234] },
        { pid: 100, exePath: winExe, cmdLine: `"${winExe}" --app_data_dir wrong`, csrfToken: 't', ports: [1234] },
        { pid: 101, exePath: winExe, cmdLine: `"${winExe}" --app_data_dir antigravity`, csrfToken: '', ports: [1234] },
        { pid: 102, exePath: winExe, cmdLine: `"${winExe}" --app_data_dir antigravity`, csrfToken: 'tok1', ports: [] },
        {
          pid: 103,
          exePath: winExe,
          cmdLine: `"${winExe}" --app_data_dir antigravity`,
          csrfToken: 'tok1',
          ports: [45123],
        },
      ],
    },
    { modelQuotaFromNormalized, groupToQuotaGroup },
  );
  assert.equal(winRes?.email, 'alice@example.invalid');
  assert.equal(winRes?.tier, 'PRO');
  assert.equal(quotaCalls, 1);

  // 2) POSIX execFileImpl path with ps -E fallback & identityOnly: true (skips quota RPC)
  quotaCalls = 0;
  const posixRes = await probeLiveLanguageServerOnce(
    macTarget,
    mockFetch,
    {
      identityOnly: true,
      execFileImpl: async (file, args) => {
        if (file === '/bin/ps' && args[0] === '-ax') {
          return { stdout: `555 ${lsCmd}\n` };
        }
        if (file === '/bin/ps' && args[0] === '-E') {
          return { stdout: `${lsCmd} ANTIGRAVITY_SERVER_CSRF_TOKEN=env_tok_555\n` };
        }
        if (file === '/usr/sbin/lsof') {
          return { stdout: 'p555\nn127.0.0.1:45124\n' };
        }
        throw new Error('unexpected exec');
      },
    },
    { modelQuotaFromNormalized, groupToQuotaGroup },
  );
  assert.equal(posixRes?.email, 'alice@example.invalid');
  assert.equal(quotaCalls, 0);
});

test('account-oauth: missing client credentials, invalid callback guards, and close cancellation', async (t) => {
  const prevId = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  t.after(() => {
    if (prevId === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevSecret;
  });

  delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  const login = new GoogleAccountLogin(async () => {});
  await assert.rejects(() => login.begin());
  assert.throws(() => login.status('nonexistent-session'));

  process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = 'demo-client-id';
  process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = 'demo-client-secret';
  const started = await login.begin();
  t.after(() => login.close());

  const authUrl = new URL(started.url);
  const redirect = authUrl.searchParams.get('redirect_uri');
  const state = authUrl.searchParams.get('state');
  assert.ok(redirect && state);

  const wrongPath = await fetch(redirect.replace('/oauth/callback', '/other'));
  assert.equal(wrongPath.status, 404);
  const wrongState = await fetch(`${redirect}?state=bad&code=abc`);
  assert.equal(wrongState.status, 400);
  const missingCode = await fetch(`${redirect}?state=${encodeURIComponent(state)}`);
  assert.equal(missingCode.status, 400);

  await login.close();
  assert.equal(login.status(started.id).phase, 'cancelled');
});
