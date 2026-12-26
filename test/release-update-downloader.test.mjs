import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkLatestGitHubRelease,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_LATEST_RELEASE_WEB_URL,
  buildFallbackWinReleaseAssetUrl,
  buildWindowsInstallerAssetNames,
  isAllowedInitialWinReleaseAssetUrl,
} from '../dist/release-update-checker.js';
import {
  ReleaseUpdateDownloader,
  parseSha256SidecarText,
} from '../dist/release-update-downloader.js';

function buildFakePeBuffer(size = 2048) {
  const buf = Buffer.alloc(size, 0x41);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x80, 60);
  buf[0x80] = 0x50; // 'P'
  buf[0x81] = 0x45; // 'E'
  buf[0x82] = 0x00;
  buf[0x83] = 0x00;
  return buf;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('parseSha256SidecarText 严格校验单行格式、64位十六进制与精确文件名', () => {
  const validHash = 'a'.repeat(64);
  const name = 'GravityBox-1.5.0-win-x64-setup.exe';
  assert.equal(parseSha256SidecarText(`${validHash}  ${name}\n`, name), validHash);
  assert.equal(parseSha256SidecarText(`${validHash.toUpperCase()} *${name}`, name), validHash);
  assert.throws(() => parseSha256SidecarText(`${validHash}  other.exe`, name));
  assert.throws(() => parseSha256SidecarText(`${validHash}  ${name}\n${validHash}  ${name}`, name));
  assert.throws(() => parseSha256SidecarText('not-a-hash  ' + name, name));
});

test('isAllowedInitialWinReleaseAssetUrl 与 checker 降级探测精确区分有/无 Windows 安装包', async () => {
  const { setup, sha256 } = buildWindowsInstallerAssetNames('1.5.0');
  const setupUrl = buildFallbackWinReleaseAssetUrl('v1.5.0', setup);
  const shaUrl = buildFallbackWinReleaseAssetUrl('v1.5.0', sha256);
  assert.ok(setupUrl && isAllowedInitialWinReleaseAssetUrl(setupUrl, 'v1.5.0', setup));
  assert.ok(shaUrl && isAllowedInitialWinReleaseAssetUrl(shaUrl, 'v1.5.0', sha256));
  assert.equal(isAllowedInitialWinReleaseAssetUrl('http://github.com/Enzoo404/gravitybox/releases/download/v1.5.0/' + setup, 'v1.5.0', setup), false);
  assert.equal(isAllowedInitialWinReleaseAssetUrl('https://evil.invalid/Enzoo404/gravitybox/releases/download/v1.5.0/' + setup, 'v1.5.0', setup), false);

  // API 403 限流 + 网页发现 v1.5.0 + .sha256 返回 200：照常标记可用并回填拼装 URL
  const withWinRes = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === GITHUB_LATEST_RELEASE_WEB_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.5.0' } });
      }
      if (u === GITHUB_LATEST_RELEASE_URL) {
        return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      }
      if (u === shaUrl) {
        return new Response(`${'b'.repeat(64)}  ${setup}\n`, { status: 200 });
      }
      throw new Error(`unexpected url ${u}`);
    },
  });
  assert.equal(withWinRes.ok, true);
  assert.equal(withWinRes.hasUpdate, true);
  assert.equal(withWinRes.windowsAssetAvailable, true);
  assert.equal(withWinRes.windowsInstallerAvailable, true);
  assert.equal(withWinRes.windowsInstallerUrl, setupUrl);
  assert.equal(withWinRes.windowsInstallerSha256Url, shaUrl);

  // API 403 限流 + 网页发现 v1.5.0 + .sha256 返回 404（仅 macOS 发版）：精准标记不可用，杜绝误报
  const macOnlyFallback = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === GITHUB_LATEST_RELEASE_WEB_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.5.0' } });
      }
      if (u === GITHUB_LATEST_RELEASE_URL) {
        return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      }
      if (u === shaUrl) {
        return new Response('Not Found', { status: 404 });
      }
      throw new Error(`unexpected url ${u}`);
    },
  });
  assert.equal(macOnlyFallback.ok, true);
  assert.equal(macOnlyFallback.windowsAssetAvailable, false);
  assert.equal(macOnlyFallback.windowsInstallerAvailable, false);
  assert.equal(macOnlyFallback.windowsInstallerUrl, undefined);
});

test('ReleaseUpdateDownloader 完整流程：流式下载 -> SHA-256 校验 -> 原子落盘 -> 二次命中缓存', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gb-win-upd-'));
  t.after(async () => {
    await rm(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const version = '1.5.0';
  const { setup, sha256: shaName } = buildWindowsInstallerAssetNames(version);
  const fakeExe = buildFakePeBuffer(4096);
  const digest = sha256Hex(fakeExe);

  let streamCallCount = 0;
  const downloader = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(`${digest}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) => {
      streamCallCount += 1;
      opts.onProgress?.({ downloadedBytes: 2048, totalBytes: fakeExe.length, percent: 50 });
      await writeFile(opts.destinationPath, fakeExe);
      opts.onProgress?.({ downloadedBytes: fakeExe.length, totalBytes: fakeExe.length, percent: 100 });
      return { finalUrl: opts.url, bytesWritten: fakeExe.length, sha256: digest };
    },
  });

  // 降级版本和非法 URL 必须拒绝
  assert.equal(downloader.startDownload({ version: '1.4.0' }).ok, false);
  assert.equal(
    downloader.startDownload({ version, installerUrl: 'https://evil.invalid/bad.exe' }).ok,
    false,
  );

  const started = downloader.startDownload({ version, silent: true });
  assert.equal(started.ok, true);
  await downloader.waitForIdle();

  const ready = downloader.getStatus();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.version, version);
  assert.equal(ready.percent, 100);
  assert.equal(ready.cached, false);
  assert.equal(streamCallCount, 1);
  assert.equal(existsSync(join(cacheDir, setup)), true);
  assert.equal(existsSync(join(cacheDir, shaName)), true);
  const meta = JSON.parse(await readFile(join(cacheDir, 'verified-cache.json'), 'utf8'));
  assert.equal(meta.sha256, digest);
  assert.equal(meta.version, version);

  // 二次启动同一版本应命中缓存快路径，零重复下载
  const second = downloader.startDownload({ version, silent: false });
  assert.equal(second.ok, true);
  await downloader.waitForIdle();
  const cachedReady = downloader.getStatus();
  assert.equal(cachedReady.phase, 'ready');
  assert.equal(cachedReady.cached, true);
  assert.equal(streamCallCount, 1, '命中本地同哈希缓存时不得重新下载');
});

test('ReleaseUpdateDownloader 拒绝哈希篡改、非法 PE 头，并支持随时取消清理临时文件', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gb-win-upd-fail-'));
  t.after(async () => {
    await rm(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const version = '1.6.0';
  const { setup } = buildWindowsInstallerAssetNames(version);
  const fakeExe = buildFakePeBuffer(4096);
  const wrongDigest = 'f'.repeat(64);

  // 1) SHA-256 不一致必须失败并清理 .part
  let lastPartPath = '';
  const badHashDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(`${wrongDigest}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) => {
      lastPartPath = opts.destinationPath;
      await writeFile(opts.destinationPath, fakeExe);
      return { finalUrl: opts.url, bytesWritten: fakeExe.length, sha256: sha256Hex(fakeExe) };
    },
  });
  badHashDl.startDownload({ version });
  await badHashDl.waitForIdle();
  assert.equal(badHashDl.getStatus().phase, 'failed');
  assert.equal(badHashDl.getStatus().errorCode, 'sha_mismatch');
  assert.equal(existsSync(lastPartPath), false, '校验失败必须删除 .part');
  assert.equal(existsSync(join(cacheDir, setup)), false);

  // 2) 非 PE 魔数必须拒收
  const notPe = Buffer.alloc(4096, 0x20);
  const notPeDigest = sha256Hex(notPe);
  const badPeDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(`${notPeDigest}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) => {
      await writeFile(opts.destinationPath, notPe);
      return { finalUrl: opts.url, bytesWritten: notPe.length, sha256: notPeDigest };
    },
  });
  badPeDl.startDownload({ version });
  await badPeDl.waitForIdle();
  assert.equal(badPeDl.getStatus().phase, 'failed');
  assert.equal(badPeDl.getStatus().errorCode, 'invalid_pe_header');

  // 3) 主动取消下载：立即进入 cancelled 并触发 AbortSignal
  let aborted = false;
  let resolveStreamEntered;
  const streamEntered = new Promise((resolve) => {
    resolveStreamEntered = resolve;
  });
  const cancelDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(`${sha256Hex(fakeExe)}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) =>
      await new Promise((_resolve, reject) => {
        resolveStreamEntered();
        if (opts.signal?.aborted) {
          aborted = true;
          reject(new Error('CANCELLED'));
          return;
        }
        opts.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('CANCELLED'));
        });
      }),
  });
  cancelDl.startDownload({ version, silent: true });
  // 同版本显式重入必须将 silent 升级为 false
  cancelDl.startDownload({ version, silent: false });
  assert.equal(cancelDl.getStatus().silent, false);
  await streamEntered;
  cancelDl.cancelDownload();
  await cancelDl.waitForIdle();
  assert.equal(aborted, true);
  assert.equal(cancelDl.getStatus().phase, 'cancelled');
});

test('NSIS 静默升级静态契约：/WAITPID 文件锁轮询、/LAUNCH 固定重拉字面量与失败回执', async () => {
  const nsi = await readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8');
  assert.ok(nsi.includes('${GetOptions} $R0 "/LAUNCH"'), '必须解析 /LAUNCH 参数');
  assert.ok(nsi.includes('${GetOptions} $R0 "/WAITPID="'), '必须解析 /WAITPID= 参数');
  assert.ok(nsi.includes('!insertmacro WaitForAppUnlockIfSilent'), 'SecCore 必须在锁校验前等待旧进程退出');
  assert.ok(nsi.includes('Exec \'"$INSTDIR\\${APP_EXE}" --post-update\''), '自动重启必须使用固定字面量 --post-update');
  assert.ok(nsi.includes('update-last-result.json'), '静默升级必须写入结构化结果回执');
  assert.ok(nsi.includes('!insertmacro WriteSilentUpdateResult "rolled_back"'), '回滚分支必须写回执');
  assert.ok(nsi.includes('!insertmacro WriteSilentUpdateResult "locked"'), '文件锁超时分支必须写回执');
});

test('R2-P2-UPDATER: sidecar 拒绝非白名单 response.url 与非法 Location，超限缓存前置短路重下', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'gb-upd-r2-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const version = '1.9.9';
  const { setup } = buildWindowsInstallerAssetNames(version);
  const fakeExe = buildFakePeBuffer(2048);

  // 0. REST API 3xx 重定向至非 443 端口必须被拒绝，网页降级 sha256 探测遇到越界 response.url 返回 undefined
  const non443Check = await checkLatestGitHubRelease({
    currentVersion: '1.4.0',
    fetchImpl: async (url) => {
      const href = String(url);
      if (href === GITHUB_LATEST_RELEASE_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://api.github.com:8443/repos/Enzoo404/gravitybox/releases/latest' } });
      }
      if (href === GITHUB_LATEST_RELEASE_WEB_URL) {
        return new Response(null, { status: 302, headers: { location: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.9.9' } });
      }
      const probeResp = new Response('ok', { status: 200 });
      Object.defineProperty(probeResp, 'url', { value: 'https://evil.example.invalid/bad.sha256' });
      return probeResp;
    },
  });
  assert.equal(non443Check.ok, true);
  assert.equal(non443Check.hasUpdate, true);
  assert.equal(non443Check.windowsInstallerAvailable, undefined);

  // 1. response.url 越界至非白名单域名 -> sha_untrusted_host
  const badRespUrlDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => {
      const resp = new Response(`${sha256Hex(fakeExe)}  ${setup}\n`, { status: 200 });
      Object.defineProperty(resp, 'url', { value: 'https://evil.example.invalid/fake.sha256' });
      return resp;
    },
  });
  badRespUrlDl.startDownload({ version });
  await badRespUrlDl.waitForIdle();
  assert.equal(badRespUrlDl.getStatus().phase, 'failed');
  assert.equal(badRespUrlDl.getStatus().errorCode, 'sha_untrusted_host');

  // 2. 非法 Location 触发 sha_redirect_failed 而非未捕获 TypeError
  const badLocDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
  });
  badLocDl.startDownload({ version });
  await badLocDl.waitForIdle();
  assert.equal(badLocDl.getStatus().phase, 'failed');
  assert.equal(badLocDl.getStatus().errorCode, 'sha_redirect_failed');

  // 3. 已有缓存文件超出 maxInstallerBytes 时前置短路并触发正常重新下载
  const oversizedCache = join(cacheDir, setup);
  await writeFile(oversizedCache, Buffer.alloc(4096, 0x41));
  let streamCalled = 0;
  const freshDl = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    maxInstallerBytes: 3000,
    fetchImpl: async () => new Response(`${sha256Hex(fakeExe)}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) => {
      streamCalled += 1;
      await writeFile(opts.destinationPath, fakeExe);
      return { bytesWritten: fakeExe.length, sha256: sha256Hex(fakeExe), finalUrl: opts.url, statusCode: 200 };
    },
  });
  freshDl.startDownload({ version });
  await freshDl.waitForIdle();
  assert.equal(streamCalled, 1, '超限缓存应短路失效并重新走安全流式下载');
  assert.equal(freshDl.getStatus().phase, 'ready');
});
