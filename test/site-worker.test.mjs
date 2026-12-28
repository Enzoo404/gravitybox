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
      name: 'GravityBox-1.4.6-win-x64-setup.exe.sha256',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64-setup.exe.sha256',
    },
    {
      name: 'GravityBox-1.4.6-win-x64.zip',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64.zip',
    },
    {
      name: 'GravityBox-1.4.6-win-x64.zip.sha256',
      browser_download_url:
        'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64.zip.sha256',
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
      {
        name: 'GravityBox-1.4.6-win-x64.zip',
        browser_download_url:
          'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/../../../../../other/repo/releases/download/v1.4.6/x.zip',
      },
      {
        name: 'GravityBox-1.4.6-win-x64.zip.sha256',
        browser_download_url:
          'https://github.com/Enzoo404/gravitybox/releases/download/v9.9.9/GravityBox-9.9.9-win-x64.zip.sha256',
      },
      null,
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
  assert.equal(
    parsed.assets.macDmgSha256,
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg.sha256',
  );
  assert.equal(parsed.assets.winExe, null);
  assert.equal(parsed.assets.winZip, null, '必须拦截 .. 路径穿越绕过');
  assert.equal(parsed.assets.winZipSha256, null, '必须拦截跨 tag 下载路径');

  const traversalRelease = parseLatestRelease({
    ...MOCK_RELEASE,
    html_url: 'https://github.com/Enzoo404/gravitybox/releases/../../../other/repo/releases/tag/v1.4.6',
    assets: 'not-an-array',
  });
  assert.ok(traversalRelease);
  assert.equal(traversalRelease.releaseUrl, 'https://github.com/Enzoo404/gravitybox/releases/latest');
  assert.equal(traversalRelease.assets.macDmg, null);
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

  // 1. /donate, /donate/ and /donate.html 301 preserving query string
  for (const path of ['/donate?lang=zh-CN', '/donate/?lang=zh-CN', '/donate.html?lang=zh-CN']) {
    const donateRes = await worker.fetch(new Request(`https://gravitybox.zanenx.com${path}`), env, {});
    assert.equal(donateRes.status, 301);
    assert.equal(donateRes.headers.get('Location'), 'https://gravitybox.zanenx.com/?lang=zh-CN#support');
    assert.equal(donateRes.headers.get('X-Frame-Options'), 'DENY');
  }

  // 2. /api/latest GET, HEAD + POST 405 with Allow header
  const latestRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal(latestRes.status, 200);
  const body = await latestRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.tag, 'v1.4.6');
  assert.ok(latestRes.headers.get('Content-Security-Policy')?.includes("default-src 'self'"));

  const headRes = await worker.fetch(
    new Request('https://gravitybox.zanenx.com/api/latest', { method: 'HEAD' }),
    env,
    {},
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');

  const postRes = await worker.fetch(
    new Request('https://gravitybox.zanenx.com/api/latest', { method: 'POST' }),
    env,
    {},
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get('Allow'), 'GET, HEAD');

  // 3. /download/* method guard, 302 to DMG/ZIP, unknown passthrough, and fallback when upstream fails
  const dlPost = await worker.fetch(
    new Request('https://gravitybox.zanenx.com/download/mac', { method: 'POST' }),
    env,
    {},
  );
  assert.equal(dlPost.status, 405);
  assert.equal(dlPost.headers.get('Allow'), 'GET, HEAD');

  const dlMac = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/mac'), env, {});
  assert.equal(dlMac.status, 302);
  assert.equal(
    dlMac.headers.get('Location'),
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-arm64.dmg',
  );

  const dlWinZip = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/win-zip'), env, {});
  assert.equal(dlWinZip.status, 302);
  assert.equal(
    dlWinZip.headers.get('Location'),
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.4.6/GravityBox-1.4.6-win-x64.zip',
  );

  const dlUnknown = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/unknown'), env, {});
  assert.equal(dlUnknown.status, 200);

  fetchMode = 'fail';
  const dlWinFallback = await worker.fetch(new Request('https://gravitybox.zanenx.com/download/win'), env, {});
  assert.equal(dlWinFallback.status, 302);
  assert.equal(dlWinFallback.headers.get('Location'), 'https://github.com/Enzoo404/gravitybox/releases/latest');

  const latestFailRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal(latestFailRes.status, 200);
  assert.equal(latestFailRes.headers.get('Cache-Control'), 'public, max-age=60');
  const failBody = await latestFailRes.json();
  assert.equal(failBody.ok, false);

  // 4. Static asset inherits full security headers
  const staticRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/'), env, {});
  assert.equal(staticRes.status, 200);
  assert.equal(staticRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(staticRes.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
});

test('site/_worker.js caches.default 命中、损坏回退与 waitUntil 写入分支', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let fetchCount = 0;
  let fetchStatus = 200;
  const store = new Map();

  globalThis.fetch = async () => {
    fetchCount += 1;
    return new Response(JSON.stringify(MOCK_RELEASE), {
      status: fetchStatus,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        store.set(req.url, res.clone());
      },
    },
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  });

  const env = { ASSETS: { fetch: async () => new Response('ok', { status: 200 }) } };

  // 1. Cache miss -> fetch -> ctx.waitUntil(cache.put)
  const pending = [];
  const res1 = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {
    waitUntil: (p) => pending.push(p),
  });
  await Promise.all(pending);
  assert.equal(res1.status, 200);
  assert.equal(fetchCount, 1);

  // 2. Cache hit -> no upstream fetch
  const res2 = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal((await res2.json()).tag, 'v1.4.6');
  assert.equal(fetchCount, 1);

  // 3. Corrupted cache entry -> fallback to upstream fetch & direct await cache.put (no waitUntil)
  for (const key of store.keys()) {
    store.set(key, new Response('{broken json', { status: 200 }));
  }
  const res3 = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal((await res3.json()).tag, 'v1.4.6');
  assert.equal(fetchCount, 2);

  // 4. Upstream 500 on cache miss -> graceful ok:false with short-TTL negative cache preventing hammering
  store.clear();
  fetchStatus = 500;
  const res4 = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal((await res4.json()).ok, false);
  assert.equal(fetchCount, 3);
  assert.equal(store.size, 1);

  const cachedNeg = [...store.values()][0];
  assert.equal(cachedNeg.headers.get('Cache-Control'), 'public, max-age=60');

  const res5 = await worker.fetch(new Request('https://gravitybox.zanenx.com/api/latest'), env, {});
  assert.equal((await res5.json()).ok, false);
  assert.equal(fetchCount, 3, '负缓存 TTL 内应直接回退，避免重复打爆 GitHub API');

  // 5. Public image assets allow cross-origin embedding while HTML/API remain same-origin
  const imgEnv = {
    ASSETS: {
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (p.endsWith('.png')) {
          return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } });
        }
        return new Response('html', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      },
    },
  };
  const ogRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/og-cover.png'), imgEnv, {});
  assert.equal(ogRes.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  const brandRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/brand-mark.png'), imgEnv, {});
  assert.equal(brandRes.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  const htmlRes = await worker.fetch(new Request('https://gravitybox.zanenx.com/'), imgEnv, {});
  assert.equal(htmlRes.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  assert.equal(res5.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
});
