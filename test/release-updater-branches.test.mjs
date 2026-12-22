import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildFallbackWinReleaseAssetUrl,
  buildWindowsInstallerAssetNames,
  checkLatestGitHubRelease,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_LATEST_RELEASE_WEB_URL,
  truncateReleaseChangelog,
} from '../dist/release-update-checker.js';
import { ReleaseUpdateDownloader } from '../dist/release-update-downloader.js';

function buildFakePeBuffer(size = 2048) {
  const buf = Buffer.alloc(size, 0x41);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(0x80, 60);
  buf[0x80] = 0x50;
  buf[0x81] = 0x45;
  buf[0x82] = 0x00;
  buf[0x83] = 0x00;
  return buf;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFakeResponse({ status = 200, headers = {}, body = '', url = '' }) {
  const res = new Response(body, { status, headers });
  if (url) {
    Object.defineProperty(res, 'url', { value: url, configurable: true });
  }
  return res;
}

test('release-update-checker: REST 重定向、SSRF response.url、大小上限、草稿/预发布与恶意资产 URL 守卫', async () => {
  // 1) response.url pointing to untrusted host must fail closed
  const badResponseUrl = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return makeFakeResponse({ status: 200, body: '{}', url: 'https://evil.example.invalid/latest' });
    },
  });
  assert.equal(badResponseUrl.ok, false);
  assert.match(badResponseUrl.error ?? '', /HTTPS GitHub endpoint required/);

  // 2) Malformed response.url must fail closed
  const malformedResponseUrl = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return makeFakeResponse({ status: 200, body: '{}', url: 'not a valid url' });
    },
  });
  assert.equal(malformedResponseUrl.ok, false);

  // 3) Untrusted redirect host rejected
  const badRedirectHost = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.invalid/api' } });
    },
  });
  assert.equal(badRedirectHost.ok, false);
  assert.match(badRedirectHost.error ?? '', /HTTPS GitHub redirect required/);

  // 4) Redirect missing location returns HTTP error
  const emptyLocation = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response(null, { status: 302 });
    },
  });
  assert.equal(emptyLocation.ok, false);
  assert.equal(emptyLocation.errorCode, 'http');

  // 5) Too many redirects rejected
  const tooManyRedirects = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 302,
        headers: { location: GITHUB_LATEST_RELEASE_URL },
      });
    },
  });
  assert.equal(tooManyRedirects.ok, false);
  assert.match(tooManyRedirects.error ?? '', /Too many redirects/);

  // 6) Valid GitHub redirect followed, hostile asset download URL rejected
  let apiCalls = 0;
  const { setup, sha256 } = buildWindowsInstallerAssetNames('1.5.0');
  const hostileAssetRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      apiCalls += 1;
      if (apiCalls === 1) {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://api.github.com/repositories/12345/releases/latest' },
        });
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v1.5.0',
          html_url: 'https://evil.example.invalid/phish',
          published_at: '2026-06-15T12:00:00Z',
          body: 'Release notes',
          assets: [
            { name: setup, browser_download_url: 'https://evil.example.invalid/fake-setup.exe' },
            { name: sha256, browser_download_url: 'https://evil.example.invalid/fake-setup.exe.sha256' },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(hostileAssetRes.ok, true);
  assert.equal(hostileAssetRes.hasUpdate, true);
  assert.equal(hostileAssetRes.windowsInstallerAvailable, false);
  assert.equal(hostileAssetRes.windowsInstallerUrl, undefined);
  assert.equal(hostileAssetRes.releaseUrl, 'https://github.com/Enzoo404/gravitybox/releases');

  // 7) Draft / prerelease / missing tag_name / oversized JSON body
  const draftRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response(JSON.stringify({ tag_name: 'v1.5.0', draft: true }), { status: 200 });
    },
  });
  assert.equal(draftRes.ok, false);

  const missingTagRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response(JSON.stringify({ tag_name: 'not-a-semver' }), { status: 200 });
    },
  });
  assert.equal(missingTagRes.ok, false);

  const oversizedRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response('x'.repeat(2 * 1024 * 1024 + 16), { status: 200 });
    },
  });
  assert.equal(oversizedRes.ok, false);
  assert.equal(oversizedRes.errorCode, 'invalid');

  // 8) 403 non-rate-limit classified as access_denied; 429 classified as rate_limited
  const deniedRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response('{"message":"Forbidden by proxy"}', { status: 403 });
    },
  });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.errorCode, 'access_denied');

  const rateLimited429 = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      if (String(url) === GITHUB_LATEST_RELEASE_WEB_URL) return new Response(null, { status: 404 });
      return new Response('{"message":"Too Many Requests"}', {
        status: 429,
        headers: { 'retry-after': '120' },
      });
    },
  });
  assert.equal(rateLimited429.ok, false);
  assert.equal(rateLimited429.errorCode, 'rate_limited');
  assert.ok(typeof rateLimited429.retryAt === 'number');

  // 9) truncateReleaseChangelog preserves app-update-en/zh blocks and avoids splitting UTF-16 surrogate pairs
  const emojiPad = '😀'.repeat(60);
  const withBlocks = `${emojiPad}\n<!-- app-update-en\n- Fix A\n-->\n<!-- app-update-zh\n- 修复 A\n-->`;
  const truncated = truncateReleaseChangelog(withBlocks, 90);
  assert.match(truncated, /app-update-en/);
  assert.match(truncated, /app-update-zh/);
  const noBlocks = truncateReleaseChangelog('😀'.repeat(10), 5);
  assert.equal(noBlocks.length, 4);
});

test('release-update-downloader: sidecar SSRF/重定向/超限/404 与 symlink/PE 校验守卫', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gb-upd-sec-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const version = '1.5.0';
  const { setup, sha256 } = buildWindowsInstallerAssetNames(version);
  const setupUrl = buildFallbackWinReleaseAssetUrl(`v${version}`, setup);
  const shaUrl = buildFallbackWinReleaseAssetUrl(`v${version}`, sha256);

  const runDl = async (dl) => {
    const startRes = dl.startDownload({
      version,
      tagName: `v${version}`,
      installerUrl: setupUrl,
      sha256Url: shaUrl,
    });
    assert.equal(startRes.ok, true);
    await dl.waitForIdle();
    return dl.getStatus();
  };

  // 1) Sidecar redirect to untrusted host blocked
  const dlBadRedirect = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.invalid/evil.sha256' } }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s1 = await runDl(dlBadRedirect);
  assert.equal(s1.phase, 'failed');
  assert.equal(s1.errorCode, 'sha_untrusted_host');

  // 2) Sidecar too many redirects blocked
  const dlLoopRedirect = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: shaUrl } }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s2 = await runDl(dlLoopRedirect);
  assert.equal(s2.phase, 'failed');
  assert.equal(s2.errorCode, 'sha_redirect_failed');

  // 3) Sidecar 404 -> missing_assets; 500 -> sha_read_failed
  const dl404 = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response('Not Found', { status: 404 }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s3 = await runDl(dl404);
  assert.equal(s3.phase, 'failed');
  assert.equal(s3.errorCode, 'missing_assets');

  const dl500 = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response('Server Error', { status: 500 }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s3b = await runDl(dl500);
  assert.equal(s3b.phase, 'failed');
  assert.equal(s3b.errorCode, 'sha_read_failed');

  // 4) Sidecar size cap exceeded -> sha_too_large (both stream body and text() fallback)
  const dlTooLarge = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response('a'.repeat(70_000), { status: 200 }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s4 = await runDl(dlTooLarge);
  assert.equal(s4.phase, 'failed');
  assert.equal(s4.errorCode, 'sha_too_large');

  const dlTooLargeTextFallback = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
      text: async () => 'b'.repeat(70_000),
    }),
    streamDownloadImpl: async () => {
      throw new Error('should not download');
    },
  });
  const s4b = await runDl(dlTooLargeTextFallback);
  assert.equal(s4b.phase, 'failed');
  assert.equal(s4b.errorCode, 'sha_too_large');

  // 5) Sidecar valid redirect hop followed + non-PE payload rejected
  const nonPeBuf = Buffer.alloc(1024, 0x55);
  const nonPeHash = sha256Hex(nonPeBuf);
  let sidecarHops = 0;
  const dlBadPe = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => {
      sidecarHops += 1;
      if (sidecarHops === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: `https://objects.githubusercontent.com/assets/${sha256}` },
        });
      }
      return new Response(`${nonPeHash}  ${setup}\n`, { status: 200 });
    },
    streamDownloadImpl: async (opts) => {
      await writeFile(opts.destinationPath, nonPeBuf);
      return {
        bytesWritten: nonPeBuf.length,
        totalBytes: nonPeBuf.length,
        sha256: nonPeHash,
        finalUrl: opts.url,
      };
    },
  });
  const s5 = await runDl(dlBadPe);
  assert.equal(s5.phase, 'failed');
  assert.equal(s5.errorCode, 'invalid_pe_header');

  // 6) Symlink placed at cached installer path never satisfies cache shortcut
  if (process.platform !== 'win32') {
    const decoy = join(cacheDir, 'decoy.exe');
    const peBuf = buildFakePeBuffer(2048);
    const peHash = sha256Hex(peBuf);
    await writeFile(decoy, peBuf);
    const targetPath = join(cacheDir, setup);
    await symlink(decoy, targetPath);

    let downloaded = false;
    const dlSym = new ReleaseUpdateDownloader({
      currentVersion: '1.4.0',
      cacheDir,
      minInstallerBytes: 512,
      fetchImpl: async () => new Response(`${peHash}  ${setup}\n`, { status: 200 }),
      streamDownloadImpl: async (opts) => {
        downloaded = true;
        await writeFile(opts.destinationPath, peBuf);
        return {
          bytesWritten: peBuf.length,
          totalBytes: peBuf.length,
          sha256: peHash,
          finalUrl: opts.url,
        };
      },
    });
    const s6 = await runDl(dlSym);
    assert.ok(downloaded || s6.phase === 'failed');
  }
});
