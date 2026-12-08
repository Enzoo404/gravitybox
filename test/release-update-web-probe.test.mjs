import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkLatestGitHubRelease,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_LATEST_RELEASE_WEB_URL,
} from '../dist/release-update-checker.js';

const TAG_BASE = 'https://github.com/Enzoo404/gravitybox/releases/tag/';

function webRedirect(location) {
  return new Response(null, { status: 302, headers: { location } });
}

function apiRelease(tag, extra = {}) {
  return new Response(
    JSON.stringify({
      tag_name: tag,
      html_url: `${TAG_BASE}${tag}`,
      published_at: '2026-12-01T00:00:00Z',
      body: '- notes',
      assets: [
        { name: `GravityBox-${tag.slice(1)}-win-x64-setup.exe` },
        { name: `GravityBox-${tag.slice(1)}-win-x64-setup.exe.sha256` },
      ],
      ...extra,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function router(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, redirect: init?.redirect });
    const handler = handlers[String(url)];
    if (!handler) throw new Error(`unexpected url ${url}`);
    return handler();
  };
  return { calls, fetchImpl };
}

test('网页优先：已是最新时零 REST API 调用，且使用 HEAD + manual 不跟随跳转', async () => {
  const { calls, fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => webRedirect(`${TAG_BASE}v1.4.0`),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, false);
  assert.equal(res.latestVersion, '1.4.0');
  assert.equal(res.source, 'web');
  assert.equal(res.releaseUrl, `${TAG_BASE}v1.4.0`);
  assert.deepEqual(calls, [{ url: GITHUB_LATEST_RELEASE_WEB_URL, method: 'HEAD', redirect: 'manual' }]);
});

test('网页发现新版本时才请求 REST API，并以 API 全量结果为准', async () => {
  const { calls, fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => webRedirect('/Enzoo404/gravitybox/releases/tag/v1.5.0'),
    [GITHUB_LATEST_RELEASE_URL]: () => apiRelease('v1.5.0'),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latestVersion, '1.5.0');
  assert.equal(res.source, undefined);
  assert.equal(res.changelog, '- notes');
  assert.equal(res.windowsAssetAvailable, true);
  assert.deepEqual(calls.map(c => c.url), [GITHUB_LATEST_RELEASE_WEB_URL, GITHUB_LATEST_RELEASE_URL]);
});

test('网页确认新版本但 API 被限流：仍提示更新（仅版本号，无更新说明与资产清单）', async () => {
  const { fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => webRedirect(`${TAG_BASE}v1.5.0`),
    [GITHUB_LATEST_RELEASE_URL]: () =>
      new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
      }),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latestVersion, '1.5.0');
  assert.equal(res.source, 'web');
  assert.equal(res.releaseUrl, `${TAG_BASE}v1.5.0`);
  assert.equal(res.changelog, undefined);
  assert.equal(res.windowsAssetAvailable, undefined);
});

test('网页与 API 均失败且 API 限流：返回 rate_limited 与 x-ratelimit-reset 换算的 retryAt', async () => {
  const nowMs = 1_799_998_000_000;
  const { fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => new Response('blocked', { status: 403 }),
    [GITHUB_LATEST_RELEASE_URL]: () =>
      new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
      }),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl, nowMs: () => nowMs });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'rate_limited');
  assert.equal(res.retryAt, 1_800_000_000_000);
  assert.equal(res.error, 'HTTP 403');
});

test('限流识别：429 + retry-after 优先；正文含 rate limit 也判定为限流；超 24h 的 reset 被忽略', async () => {
  const nowMs = 1_700_000_000_000;
  const retryAfter = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webProbe: false,
    nowMs: () => nowMs,
    fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '120' } }),
  });
  assert.equal(retryAfter.errorCode, 'rate_limited');
  assert.equal(retryAfter.retryAt, nowMs + 120_000);

  const bodyOnly = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webProbe: false,
    nowMs: () => nowMs,
    fetchImpl: async () =>
      new Response('{"message":"You have exceeded a secondary rate limit"}', {
        status: 403,
        headers: { 'x-ratelimit-reset': String(Math.floor(nowMs / 1000) + 3 * 86400) },
      }),
  });
  assert.equal(bodyOnly.errorCode, 'rate_limited');
  assert.equal(bodyOnly.retryAt, null);
});

test('普通 403（网关/代理拦截）归类为 access_denied，其余 HTTP 错误归类为 http', async () => {
  const denied = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webProbe: false,
    fetchImpl: async () => new Response('<html>Forbidden by gateway</html>', { status: 403 }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.errorCode, 'access_denied');
  assert.equal(denied.retryAt, null);

  const server = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webProbe: false,
    fetchImpl: async () => new Response('boom', { status: 502 }),
  });
  assert.equal(server.errorCode, 'http');
  assert.equal(server.error, 'HTTP 502');

  const network = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webProbe: false,
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    },
  });
  assert.equal(network.errorCode, 'network');
});

test('网页跳转来源校验：非 github.com、http 降级、非本仓库路径、非 semver 标签均回退 REST API', async () => {
  const badLocations = [
    'https://evil.invalid/Enzoo404/gravitybox/releases/tag/v9.9.9',
    'http://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
    'https://github.com/someone/else/releases/tag/v9.9.9',
    'https://github.com/Enzoo404/gravitybox/releases',
    'https://github.com/Enzoo404/gravitybox/releases/tag/nightly',
    // 运行时拼接带凭据的 URL，避免字面量被隐私门禁误判为邮箱。
    (() => {
      const u = new URL('https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9');
      u.username = 'user';
      u.password = 'secret';
      return u.href;
    })(),
  ];
  for (const location of badLocations) {
    const { calls, fetchImpl } = router({
      [GITHUB_LATEST_RELEASE_WEB_URL]: () => webRedirect(location),
      [GITHUB_LATEST_RELEASE_URL]: () => apiRelease('v1.4.0'),
    });
    const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
    assert.equal(res.ok, true, location);
    assert.equal(res.hasUpdate, false, location);
    assert.equal(res.source, undefined, `${location} 必须回退到 REST API`);
    assert.equal(calls.length, 2, location);
  }
});

test('网页探测抛错或返回 200 时静默回退 REST API，不影响原有结果', async () => {
  const { calls, fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => {
      throw new Error('ETIMEDOUT');
    },
    [GITHUB_LATEST_RELEASE_URL]: () => apiRelease('v1.5.0'),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(calls.length, 2);

  const ok200 = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    webFetchImpl: async () => new Response('<html></html>', { status: 200 }),
    fetchImpl: async () => apiRelease('v1.4.0'),
  });
  assert.equal(ok200.ok, true);
  assert.equal(ok200.source, undefined);
});

test('网页标签带预发布后缀时按 semver 主体比较，且 releaseUrl 指向对应标签页', async () => {
  const { fetchImpl } = router({
    [GITHUB_LATEST_RELEASE_WEB_URL]: () => webRedirect(`${TAG_BASE}v1.4.0-hotfix`),
  });
  const res = await checkLatestGitHubRelease({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, false);
  assert.equal(res.releaseUrl, `${TAG_BASE}v1.4.0-hotfix`);
});
