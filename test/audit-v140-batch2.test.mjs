import test from 'node:test';
import { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  clearRemoteBundleFingerprints,
  getLatestSupportedBundleVersion,
  isSupportedBundleHash,
} from '../dist/bundle.js';
import { DictionaryFeedManager, sanitizeRemoteManifest } from '../dist/dictionary-feed.js';
import {
  containsRedactedProxyCredentials,
  normalizeManualProxyUrl,
  proxyUrlHasCredentials,
  setRuntimeProxyConfig,
  getRuntimeProxyConfig,
} from '../dist/proxy.js';
import { LocalizationCoordinator } from '../dist/controller/localization-coordinator.js';
import { CdpSessionManager } from '../dist/controller/cdp-session-manager.js';
import { executeRemotePricingSync } from '../dist/usage-pricing.js';
import {
  getEffectiveModelDisplayName,
  getModelMappingEpoch,
  getRemoteModelSpec,
  resetAndRegisterRemoteModelMetadata,
} from '../dist/model-catalog.js';
import { UsageStatsManager } from '../dist/usage.js';
import { buildRemoteEnvironmentId } from '../dist/remote-usage-sync.js';
import { resolveHudBootContext } from '../runtime/hud-bootstrap.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSampleEntries(count = 100, extra = {}) {
  const entries = {};
  for (let i = 0; i < count; i += 1) {
    entries[`Sample label ${i}`] = `示例标签 ${i}`;
  }
  return { ...entries, ...extra };
}

describe('v1.4.0 第二批审计修复回归验证 (B02-02 ~ B02-10)', { concurrency: false }, () => {
  test('B02-02 & B02-08: 后端拒绝脱敏占位符凭据并保留已有凭据，前端规则支持显式默认端口 :80/:443 与 IPv6', async () => {
    const prev = getRuntimeProxyConfig();
    try {
      assert.equal(containsRedactedProxyCredentials('http://user:[REDACTED]@127.0.0.1:7890'), true);
      assert.equal(containsRedactedProxyCredentials('http://user:%5BREDACTED%5D@127.0.0.1:7890'), true);
      assert.equal(containsRedactedProxyCredentials('http://alice:secret@127.0.0.1:7890'), false);

      assert.throws(() => normalizeManualProxyUrl('http://user:[REDACTED]@127.0.0.1:7890'));
      assert.throws(() => normalizeManualProxyUrl('http://user:%5BREDACTED%5D@127.0.0.1:7890'));
      assert.throws(() => normalizeManualProxyUrl('http://[REDACTED]@127.0.0.1:7890'));

      // 显式默认端口与 IPv6 支持
      assert.equal(normalizeManualProxyUrl('http://127.0.0.1:80'), 'http://127.0.0.1:80');
      assert.equal(normalizeManualProxyUrl('https://proxy.example.com:443'), 'https://proxy.example.com:443');
      assert.equal(normalizeManualProxyUrl('http://[::1]:7890'), 'http://[::1]:7890');

      assert.equal(proxyUrlHasCredentials('http://alice:secret@127.0.0.1:7890'), true);
      assert.equal(proxyUrlHasCredentials('http://127.0.0.1:7890'), false);

      // 保存带凭据代理，切 off 再切回 manual（不传 manualUrl）应保留原凭据
      setRuntimeProxyConfig({ mode: 'manual', manualUrl: 'http://alice:secret@127.0.0.1:7890' });
      setRuntimeProxyConfig({ mode: 'off' });
      const restored = setRuntimeProxyConfig({ mode: 'manual' });
      assert.equal(restored.mode, 'manual');
      assert.equal(restored.manualUrl, 'http://alice:secret@127.0.0.1:7890');

      // 验证 Windows SettingsPage.tsx 中的 validateManualProxyInput 逻辑源码包含显式端口正则且能通过 :80/:443/IPv6
      const settingsSource = await readFile(
        join(REPO_ROOT, 'windows', 'app', 'src', 'pages', 'SettingsPage.tsx'),
        'utf8'
      );
      assert.match(settingsSource, /hasRedactedProxyPlaceholder/);
      assert.match(settingsSource, /stripProxyCredentials/);
      assert.match(settingsSource, /hostPort\.match\(\/\^\\\[/);
      assert.match(settingsSource, /const rawPortPart = hostPort\.startsWith\('\['\) \? portMatch\[1\] : portMatch\[2\]/);
    } finally {
      setRuntimeProxyConfig(prev);
    }
  });

  test('B02-03: 预注册 bootEngine 默认 shellValidated=false，runtime/engine.js 与 hud-bootstrap.js 拒绝子 frame 且守卫非直注新文档', async () => {
    const engineCode = await readFile(join(REPO_ROOT, 'runtime', 'engine.js'), 'utf8');

    const coord = new LocalizationCoordinator({
      getDictionary: () => ({ version: '1.0.0', entries: { Settings: '设置' } }),
      getEffectiveHudLocale: () => 'zh-Hans',
      getLocale: () => 'zh-Hans',
      isPaused: () => false,
      isHudEnabled: () => false,
      isShortcutEnabled: () => false,
      getEndpoint: () => undefined,
      getStatus: () => ({ schema: 1, mode: 'connected', message: '', windows: 0, dictionaryVersion: '1.0.0', entries: 1, errors: [], rssMB: 0, updatedAt: '', pid: 1 }),
      getFixture: () => undefined,
      getPages: () => new Map(),
      activeAppPath: () => '/Applications/Antigravity.app',
      getStateDir: () => undefined,
      isStopped: () => false,
      isDormant: () => false,
      checkPageService: async () => true,
      ensureIsolatedContext: async () => undefined,
      evaluateInIsolatedWorld: async () => undefined,
      applyDocumentRegistration: async () => {},
      publish: () => {},
      t: k => k,
    });

    const preRegScript = coord.bootEngine('http://127.0.0.1:9222/');
    assert.match(preRegScript, /"shellValidated":false/);

    const directScript = coord.bootEngine('http://127.0.0.1:9222/', undefined, { shellValidated: true });
    assert.match(directScript, /"shellValidated":true/);

    // 1. 子 frame (window.self !== window.top) 下执行 engine.js 不得安装 __GRAVITYBOX_ENGINE_V1__
    const subFrameSandbox = {
      globalThis: {},
      URL,
      CSS: { escape: s => s },
      window: { self: { id: 'sub' }, top: { id: 'top' }, addEventListener() {} },
      location: { origin: 'http://127.0.0.1:9222', pathname: '/', href: 'http://127.0.0.1:9222/' },
      document: { body: { tagName: 'BODY' }, querySelector: () => null, querySelectorAll: () => [] },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    subFrameSandbox.globalThis = subFrameSandbox;
    vm.runInNewContext(
      `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({
        origin: 'http://127.0.0.1:9222',
        path: '/',
        dictionary: { version: '1.0.0', entries: { Settings: '设置' } },
        conservative: false,
        runtimeId: 'r1',
        shortcutEnabled: false,
        hudEnabled: false,
        translationEnabled: true,
        languageMode: 'zh',
        locale: 'zh-Hans',
        shellValidated: true,
      })};\n${engineCode}`,
      subFrameSandbox
    );
    assert.equal(subFrameSandbox.__GRAVITYBOX_ENGINE_V1__, undefined, '子 frame 不得激活翻译引擎');

    // 2. 顶层 frame 在 shellValidated=false 且 DOM 结构未满足时（即使 conservative=false）也不得安装引擎
    const unvalidatedSandbox = {
      globalThis: {},
      URL,
      CSS: { escape: s => s },
      window: null,
      location: { origin: 'http://127.0.0.1:9222', pathname: '/', href: 'http://127.0.0.1:9222/' },
      document: { body: { tagName: 'BODY' }, querySelector: () => null, querySelectorAll: () => [] },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
    };
    unvalidatedSandbox.window = unvalidatedSandbox;
    unvalidatedSandbox.self = unvalidatedSandbox;
    unvalidatedSandbox.top = unvalidatedSandbox;
    unvalidatedSandbox.globalThis = unvalidatedSandbox;
    vm.runInNewContext(
      `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({
        origin: 'http://127.0.0.1:9222',
        path: '/',
        dictionary: { version: '1.0.0', entries: { Settings: '设置' } },
        conservative: false,
        runtimeId: 'r1',
        shortcutEnabled: false,
        hudEnabled: false,
        translationEnabled: true,
        languageMode: 'zh',
        locale: 'zh-Hans',
        shellValidated: false,
      })};\n${engineCode}`,
      unvalidatedSandbox
    );
    assert.equal(unvalidatedSandbox.__GRAVITYBOX_ENGINE_V1__, undefined, '未通过结构检查的预注册新文档不得安装引擎');
    assert.ok(unvalidatedSandbox.__GRAVITYBOX_PENDING_BOOT__, '应进入 DOM 结构等待观察器');

    // 3. hud-bootstrap.js 也拒绝子 frame
    const prevWindow = globalThis.window;
    const prevLocation = globalThis.location;
    try {
      globalThis.window = { self: { id: 'sub' }, top: { id: 'top' } };
      globalThis.location = { origin: 'http://127.0.0.1:9222', pathname: '/' };
      const hudRes = resolveHudBootContext();
      assert.equal(hudRes.allowed, false, 'hud-bootstrap.js 必须在子 frame 拒绝挂载');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
    }
  });

  test('B02-04: SSH 窗口在同一 targetId 下换源时必须失效旧身份并重新验证生成新 remoteKey/hostLabel/environmentId', async () => {
    let verifyCalls = 0;
    const originChangedCalls = [];
    const contextClearedCalls = [];
    const queuedBootstraps = [];
    let currentVerifyHost = 'alpha.example.internal';

    const mgr = new CdpSessionManager({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/profile',
      verifyRemoteWindow: async ({ url }) => {
        verifyCalls += 1;
        const origin = new URL(url).origin;
        return {
          status: 'verified',
          identity: {
            kind: 'remote',
            remoteKey: `ssh:${currentVerifyHost}@${origin}`,
            hostLabel: currentVerifyHost,
            origin,
            verifiedBy: 'process',
          },
        };
      },
      getStatus: () => ({
        schema: 1,
        mode: 'connected',
        message: '',
        windows: 1,
        dictionaryVersion: '1.0.0',
        entries: 0,
        errors: [],
        rssMB: 0,
        updatedAt: '',
        pid: 1,
      }),
      isObserveOnly: () => false,
      isDormant: () => false,
      isHudEnabled: () => false,
      getBootScript: () => '/*boot*/',
      getRegistrationMeta: () => ({ verifiedBundle: true, fullTranslation: true }),
      onEndpointConnected: async () => {},
      onTargetAttached: async () => {},
      onTargetDetached: () => {},
      onTargetContextCleared: id => contextClearedCalls.push(id),
      onTargetOriginChanged: (id, origin) => originChangedCalls.push({ id, origin }),
      onLanguageChanged: () => {},
      onHudBridgeBinding: () => {},
      onQueueBootstrap: async s => {
        queuedBootstraps.push({ url: s.url, remoteKey: s.remoteKey, hostLabel: s.hostLabel, environmentId: s.environmentId });
      },
      onSyncCompleted: () => {},
      publish: () => {},
      t: k => k,
    });

    mgr.endpoint = {
      port: 9222,
      pid: 12345,
      appVersion: '2.38.0',
      appPath: '/Applications/Antigravity.app',
      browserURL: 'ws://127.0.0.1:9222/devtools/browser/mock',
    };

    const listeners = new Map();
    const fakeCdp = {
      send: async method => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'reg-new' };
        return {};
      },
      on: (evt, fn) => listeners.set(evt, fn),
      close: () => {},
    };

    const session = {
      cdp: fakeCdp,
      targetId: 'target-ssh-1',
      contextId: 101,
      navigationGeneration: 0,
      url: 'https://127.0.0.1:41001/',
      updateChain: Promise.resolve(),
      sourceKind: 'remote',
      verifiedOrigin: 'https://127.0.0.1:41001',
      remoteKey: 'ssh:alpha.example.internal@https://127.0.0.1:41001',
      environmentId: 'ssh:alpha.example.internal',
      hostLabel: 'alpha.example.internal',
      lastFocusedAt: Date.now(),
    };
    mgr.pages.set('target-ssh-1', session);
    mgr.remoteRegistry.upsertConnectedRemoteSession(session);

    // 模拟同一个 targetId 导航到另一个允许的回环 origin
    currentVerifyHost = 'beta.example.internal';
    const reverified = await mgr.reverifyRemoteOriginChange(session, 'https://127.0.0.1:42002/');
    assert.equal(reverified, true);
    assert.equal(verifyCalls, 1);
    assert.equal(session.verifiedOrigin, 'https://127.0.0.1:42002');
    assert.equal(session.hostLabel, 'beta.example.internal');
    assert.equal(session.remoteKey, 'ssh:beta.example.internal@https://127.0.0.1:42002');
    assert.equal(session.environmentId, buildRemoteEnvironmentId('beta.example.internal'));
    assert.notEqual(session.environmentId, buildRemoteEnvironmentId('alpha.example.internal'));
    assert.equal(
      mgr.remoteRegistry.remoteSessions.get('ssh:alpha.example.internal@https://127.0.0.1:41001')?.state,
      'disconnected',
      '旧主机身份必须立即标记为 disconnected'
    );
    assert.equal(
      mgr.remoteRegistry.remoteSessions.get('ssh:beta.example.internal@https://127.0.0.1:42002')?.state,
      'connected',
      '新主机身份必须建立并处于 connected 状态'
    );
    assert.ok(originChangedCalls.some(c => c.origin === 'https://127.0.0.1:42002'));
    assert.ok(contextClearedCalls.includes('target-ssh-1'));

    // 换源后若验证失败，必须 detach 且绝不沿用旧身份
    mgr.deps.verifyRemoteWindow = async () => ({ status: 'rejected', reason: 'not_ssh_kind' });
    const rejected = await mgr.reverifyRemoteOriginChange(session, 'https://127.0.0.1:43003/');
    assert.equal(rejected, false);
    assert.equal(mgr.pages.has('target-ssh-1'), false);
    assert.equal(session.detaching, true);
  });

  test('B02-05: 未通过字节验收或与 base.json 错配的清单指纹不得提升，缺失 dictionaryBaseSha256 拒绝提升', async () => {
    const builtinLatest = getLatestSupportedBundleVersion();
    // 1. trust !== explicit-byte-extraction 的非内置版本必须被过滤掉，既不进 remoteOnlyBundles 也不算 latestVersion
    const unverifiedManifest = sanitizeRemoteManifest(
      {
        schema: 1,
        versions: {
          [builtinLatest]: {
            bundleSha256: 'a'.repeat(64),
            trust: 'explicit-byte-extraction',
            byteVerifiedAt: '2026-12-01T00:00:00Z',
          },
          '99.99.0': {
            bundleSha256: 'b'.repeat(64),
            trust: 'reviewed-repository-snapshot',
            byteVerifiedThisRun: false,
            byteVerifiedAt: '2026-12-10T00:00:00Z',
          },
        },
      },
      builtinLatest
    );
    assert.equal(unverifiedManifest.latestVersion, builtinLatest);
    assert.deepEqual({ ...unverifiedManifest.remoteOnlyBundles }, {});

    // 2. dictionaryBaseSha256 与实际拉取的 base.json 错配时拒绝提交
    const dir = await mkdtemp(join(tmpdir(), 'gb-b02-05-'));
    const baseDir = join(dir, 'dict');
    const stateDir = join(dir, 'state');
    await mkdir(baseDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    const builtinEntries = makeSampleEntries(100);
    await writeFile(join(baseDir, 'base.json'), JSON.stringify(builtinEntries));

    const remoteDictBody = JSON.stringify({ ...builtinEntries, 'Mismatch Test': '错配测试' });
    const fakeSha = sha256Hex('mismatch-bundle');
    const server = createServer((req, res) => {
      if (req.url === '/assets/ui-extraction-manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            schema: 1,
            dictionaryBaseSha256: '0'.repeat(64), // 故意错配
            versions: {
              '99.77.0': {
                bundleSha256: fakeSha,
                trust: 'explicit-byte-extraction',
                byteVerifiedAt: '2026-12-10T00:00:00Z',
              },
            },
          })
        );
        return;
      }
      if (req.url === '/dict/base.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(remoteDictBody);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const mgr = new DictionaryFeedManager({
        stateDir,
        baseDir,
        testBaseUrl: `http://127.0.0.1:${port}`,
        onApplied: async () => {},
      });
      await mgr.hydrateOnStartup(false);
      const res = await mgr.syncNow({ force: true });
      assert.equal(res.synced, false);
      assert.equal(isSupportedBundleHash('99.77.0', fakeSha), false, '快照摘要错配不得提升新指纹');
    } finally {
      clearRemoteBundleFingerprints();
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('B02-06: 词典同步开关写盘失败时不得改变内存 autoSyncEnabled 状态', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b02-06-'));
    const baseDir = join(dir, 'dict');
    const stateDir = join(dir, 'state');
    await mkdir(baseDir, { recursive: true });
    await mkdir(join(stateDir, 'remote-feed', 'dictionary-preferences.json'), { recursive: true });
    await writeFile(join(baseDir, 'base.json'), JSON.stringify(makeSampleEntries(100)));

    try {
      const mgr = new DictionaryFeedManager({
        stateDir,
        baseDir,
        onApplied: async () => {},
      });
      await mgr.hydrateOnStartup(false);
      assert.equal(mgr.isAutoSyncEnabled(), false);
      await assert.rejects(() => mgr.setAutoSyncEnabled(true));
      assert.equal(mgr.isAutoSyncEnabled(), false, '写盘失败后内存状态必须维持原值 false');
      assert.equal(mgr.isAutoSyncDue(), false, '写盘失败后不得触发到期调度');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('B02-07 & B02-09: 定价缓存写盘失败不污染全局模型目录；无有效缓存的 304 不得报同步成功', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b02-07-09-'));
    const cacheAsDir = join(dir, 'remote_pricing.json');
    const syncStatePath = join(dir, 'pricing-sync-status.json');
    await mkdir(cacheAsDir, { recursive: true }); // 让 atomicJson 写入必然失败

    // 重置一个基线远程目录便于观察 epoch 和 displayName
    resetAndRegisterRemoteModelMetadata({
      models: {
        MODEL_BASE_ONLY: { displayName: 'Baseline Model' },
      },
    });
    const epochBefore = getModelMappingEpoch();

    const originalFetch = globalThis.fetch;
    try {
      // B02-07: 服务器返回有效含新模型目录的 feed，但本地缓存写盘失败
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            schema: 1,
            version: '2099-01-01',
            updatedAt: '2099-01-01T00:00:00Z',
            models: {
              MODEL_GHOST_NEW: { displayName: 'Ghost Model Should Not Publish' },
            },
            prices: {
              'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const state = {
        lastRemoteSyncAt: 0,
        lastSyncSuccess: false,
        lastCheckAt: 0,
        lastCheckSuccess: false,
        nextAutoSyncAt: 0,
        lastSyncError: null,
        lastSyncedSourceUrl: '',
        lastSyncedVersion: '',
        lastSyncedUpdatedAt: '',
        lastSyncedEtag: '',
        lastSyncedSha256: '',
      };

      const failRes = await executeRemotePricingSync({
        candidateUrls: ['http://127.0.0.1:19999/pricing.json'],
        remotePricingCachePath: cacheAsDir,
        pricingSyncStatePath: syncStatePath,
        state,
        now: Date.now(),
        force: true,
        allowLoopback: true,
      });
      assert.equal(failRes.synced, false);
      assert.equal(getModelMappingEpoch(), epochBefore, '写盘失败后 modelMappingEpoch 不得变更');
      assert.equal(getRemoteModelSpec('MODEL_GHOST_NEW'), undefined, '未落盘的远端模型规格不得泄漏至内存目录');
      assert.equal(getEffectiveModelDisplayName('MODEL_BASE_ONLY'), 'Baseline Model', '原有模型目录应保持完好');

      // B02-09: 无可用缓存时上游误返 304 不得报同步成功
      const missingCachePath = join(dir, 'nonexistent_remote_pricing.json');
      globalThis.fetch = async () => new Response(null, { status: 304 });
      const res304 = await executeRemotePricingSync({
        candidateUrls: ['http://127.0.0.1:19999/pricing.json'],
        remotePricingCachePath: missingCachePath,
        pricingSyncStatePath: syncStatePath,
        state: { ...state, lastSyncedEtag: '"stale-etag"' },
        now: Date.now(),
        force: false,
        allowLoopback: true,
      });
      assert.equal(res304.synced, false, '无可用缓存时的 304 必须视为失败而非成功');
    } finally {
      globalThis.fetch = originalFetch;
      resetAndRegisterRemoteModelMetadata({});
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('B02-10: 设置 GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK=1 时，用量汇总零自动请求而手动检查仍正常', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b02-10-'));
    const geminiDir = join(dir, 'gemini');
    const stateDir = join(dir, 'state');
    await mkdir(geminiDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const prevDisableEnv = process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK;
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    try {
      process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK = '1';
      globalThis.fetch = async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            schema: 1,
            version: '2099-02-01',
            updatedAt: '2099-02-01T00:00:00Z',
            prices: {
              'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const mgr = new UsageStatsManager({
        geminiDir,
        stateDir,
        remotePricingUrl: 'http://127.0.0.1:19999/pricing.json',
      });
      mgr.setAutoRemotePricingSync(true);

      await mgr.getUsageSummary(false);
      await new Promise(r => setTimeout(r, 30));
      assert.equal(fetchCalls, 0, '禁网环境变量开启时，用量汇总不得绕过门禁触发自动定价请求');

      const autoRes = await mgr.syncRemotePricing(undefined, false);
      assert.equal(autoRes.synced, false);
      assert.equal(fetchCalls, 0);

      const manualRes = await mgr.syncRemotePricing(undefined, true);
      assert.equal(manualRes.synced, true, '手动强制检查不受自动禁网标志限制');
      assert.equal(fetchCalls, 1);

      await mgr.shutdown();
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDisableEnv === undefined) {
        delete process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK;
      } else {
        process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK = prevDisableEnv;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
