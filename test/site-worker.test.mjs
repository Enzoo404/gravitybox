import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { parseLatestRelease } from '../site/_worker.js';

const MOCK_RELEASE = {
  draft: false,
  prerelease: false,
  tag_name: 'v1.4.6',
  published_at: '2026-12-26T00:00:00Z',
  html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.4.6',
  assets: [
    {
      name: 'GravityBox-1.4.6-arm64.dmg',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg',
    },
    {
      name: 'GravityBox-1.4.6-arm64.dmg.sha256',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg.sha256',
    },
    {
      name: 'GravityBox-1.4.6-win-x64-setup.exe',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64-setup.exe',
    },
    {
      name: 'GravityBox-1.4.6-win-x64.zip',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64.zip',
    },
  ],
};

test('site/_worker.js parseLatestRelease 过滤 draft/prerelease/非法 tag 与非官方下载域名', () => {
  assert.equal(parseLatestRelease(null), null);
  assert.equal(parseLatestRelease({ ...MOCK_RELEASE, draft: true }), null);
  assert.equal(parseLatestRelease({ ...MOCK_RELEASE, prerelease: true }), null);
  assert.equal(parseLatestRelease({ ...MOCK_RELEASE, tag_name: 'invalid-tag' }), null);

  const parsed = parseLatestRelease({
    ...MOCK_RELEASE,
    html_url: 'https://evil.example.invalid/releases/tag/v1.4.6',
    assets: [
      ...MOCK_RELEASE.assets.slice(0, 2),
      {
        name: 'GravityBox-1.4.6-win-x64-setup.exe',
        browser_download_url: 'https://evil.example.invalid/malware-win-x64-setup.exe',
      },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.tag, 'v1.4.6');
  assert.equal(parsed.version, '1.4.6');
  assert.equal(parsed.releaseUrl, 'https://github.com/Enzoo404/gravitybox/releases/latest');
  assert.equal(
    parsed.assets.macDmg,
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg',
  );
  assert.equal(parsed.assets.winExe, null);
});

test('site/_worker.js 路由：/donate 301 跳转、/api/latest 与 /download/* 安全头及回退', async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchMode = 'ok';
  globalThis.fetch = async () => {
    if (fetchMode === 'fail') throw new Error('network down');
    return new Response(JSON.stringify(MOCK_RELEASE), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const env = {
    ASSETS: {
      fetch: async () => new Response('<html>ok</html>', { status: 200 }),
    },
  };

  // 1. /donate 301 preserving query string
  const donateRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/donate?lang=zh-CN'), env, {});
  assert.equal(donateRes.status, 301);
  assert.equal(donateRes.headers.get('Location'), 'https://gravitybox.zanenx.com/?lang=zh-CN#support');
  assert.equal(donateRes.headers.get('X-Frame-Options'), 'DENY');

  // 2. /api/latest GET + POST 405
  const latestRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal(latestRes.status, 200);
  const body = await latestRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.tag, 'v1.4.6');
  assert.ok(latestRes.headers.get('Content-Security-Policy')?.includes("default-src 'self'"));

  const postRes = await worker.fetch(
    new Request('https://gravitybox.zanenx.com/api/latest', { method: 'POST' }),
    env,
    {},
  );
  assert.equal(postRes.status, 405);

  // 3. /download/mac 302 to DMG, and fallback when upstream fails
  const dlMac = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/mac'), env, {});
  assert.equal(dlMac.status, 302);
  assert.equal(
    dlMac.headers.get('Location'),
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg',
  );

  fetchMode = 'fail';
  const dlWinFallback = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/win'), env, {});
  assert.equal(dlWinFallback.status, 302);
  assert.equal(dlWinFallback.headers.get('Location'), 'https://github.com/Enzoo404/gravitybox/releases/latest');

  // 4. Static asset inherits full security headers
  const staticRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/'), env, {});
  assert.equal(staticRes.status, 200);
  assert.equal(staticRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(staticRes.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
});
