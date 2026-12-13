import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as proxyBarrel from '../dist/proxy.js';
import { safeDecodeComponent, unbracketHost } from '../dist/proxy/url.js';
import { findChromeBinary, resolveChromeBinaryOrThrow } from '../tools/lib/chrome.mjs';
import { isDirectEntry, SHA256_HEX_RE } from '../tools/lib/common.mjs';
import { parseRunTestArgs } from '../tools/run-tests.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('proxy 模块化拆解：薄 barrel 完整再导出、unbracketHost/safeDecodeComponent 行为正确且无反向依赖', () => {
  const expectedExports = [
    'containsRedactedProxyCredentials',
    'normalizeManualProxyUrl',
    'proxyUrlHasCredentials',
    'redactProxyUrl',
    'shouldBypassProxy',
    'clearSystemProxyCache',
    'parseEnvProxySnapshot',
    'parseScutilProxyOutput',
    'parseWindowsInternetSettingsOutput',
    'readSystemProxySnapshot',
    'resolveWindowsRegExePath',
    'getRuntimeProxyConfig',
    'loadProxyConfigFromStateDir',
    'readMacProxyAuthFromKeychain',
    'resolveEffectiveProxy',
    'setRuntimeProxyConfig',
    'createProxyFetch',
    'downloadFileWithProxy',
    'fetchWithProxy',
    'isRedirectStatus',
    'resolveOutboundFetch',
  ];
  for (const name of expectedExports) {
    assert.ok(name in proxyBarrel, `dist/proxy.js 必须保留导出 ${name}`);
  }

  assert.equal(unbracketHost('[::1]'), '::1');
  assert.equal(unbracketHost('example.test'), 'example.test');
  assert.equal(safeDecodeComponent('a%20b'), 'a b');
  assert.equal(safeDecodeComponent('%E0%A4%A'), '%E0%A4%A');
  assert.equal(proxyBarrel.isRedirectStatus(302), true);
  assert.equal(proxyBarrel.isRedirectStatus(200), false);

  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
  assert.ok(readSrc('src/proxy.ts').split('\n').length < 60, 'src/proxy.ts 应保持为薄 barrel');
  assert.doesNotMatch(readSrc('src/proxy/url.ts'), /from '\.\/(?:bypass|system-proxy|config|transport)\.js'/);
  assert.doesNotMatch(readSrc('src/proxy/bypass.ts'), /from '\.\/(?:system-proxy|config|transport)\.js'/);
  assert.doesNotMatch(readSrc('src/proxy/system-proxy.ts'), /from '\.\/(?:config|transport)\.js'/);
  assert.doesNotMatch(readSrc('src/proxy/config.ts'), /from '\.\/transport\.js'/);
  assert.match(readSrc('src/release-update-checker.ts'), /isRedirectStatus/);
  assert.match(readSrc('src/release-update-downloader.ts'), /isRedirectStatus/);
});

test('ipc/context: WriteCommandOutcome 收口至 context.ts，消除兄弟写 handler 横向依赖及死字段', () => {
  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
  const ctxSrc = readSrc('src/ipc/context.ts');
  assert.match(ctxSrc, /export type WriteCommandOutcome\s*=/);
  assert.doesNotMatch(ctxSrc, /\bgetBackendLease\b/);
  assert.doesNotMatch(ctxSrc, /\bisStopping\b/);

  for (const rel of [
    'src/ipc/handlers/write-usage.ts',
    'src/ipc/handlers/write-localization.ts',
    'src/ipc/handlers/write-system.ts',
    'src/ipc/router.ts',
  ]) {
    assert.doesNotMatch(readSrc(rel), /WriteCommandOutcome.*write-accounts\.js/);
  }
});

test('tools/lib 与 run-tests: 共享 Chrome 探测、SHA256 正则、isDirectEntry 与单文件参数解析', () => {
  assert.equal(SHA256_HEX_RE.test('a'.repeat(64)), true);
  assert.equal(SHA256_HEX_RE.test('A'.repeat(64)), false);
  assert.equal(SHA256_HEX_RE.test('a'.repeat(63)), false);

  const selfFilePath = fileURLToPath(import.meta.url);
  const selfFileUrl = pathToFileURL(selfFilePath).href;
  const otherFilePath = join(REPO_ROOT, 'tools', 'run-tests.mjs');
  assert.equal(isDirectEntry(selfFileUrl, selfFilePath), true);
  assert.equal(isDirectEntry(selfFileUrl, otherFilePath), false);
  assert.equal(isDirectEntry(selfFileUrl, ''), false);

  const picked = findChromeBinary({
    env: { CHROME_BIN: '/fake/chrome-bin' },
    existsFn: (p) => p === '/fake/chrome-bin',
    includeTestBrowser: false,
  });
  assert.equal(picked, '/fake/chrome-bin');
  assert.throws(
    () => resolveChromeBinaryOrThrow({ env: {}, existsFn: () => false, includeTestBrowser: false }),
    /未找到可用的 Chrome/,
  );

  assert.deepEqual(parseRunTestArgs([]), { mode: 'all', files: [] });
  assert.deepEqual(parseRunTestArgs(['--fast']), { mode: 'fast', files: [] });
  assert.deepEqual(parseRunTestArgs(['--native']), { mode: 'native', files: [] });
  assert.deepEqual(parseRunTestArgs(['test/a.test.mjs', 'test/b.test.mjs']), {
    mode: 'explicit',
    files: ['test/a.test.mjs', 'test/b.test.mjs'],
  });
  assert.throws(() => parseRunTestArgs(['--typo']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', '--native']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', 'test/a.test.mjs']), /用法/);
});
