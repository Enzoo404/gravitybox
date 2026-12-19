import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import { createServer, } from 'node:net';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Controller } from '../dist/controller.js';
import {
  THINKING_EFFORT_SUFFIX_TOKENS,
  THINKING_EFFORT_SUFFIX_RE,
  THINKING_EFFORT_OR_LATEST_SUFFIX_RE,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
  extractThinkingEffort,
  normalizeModelId,
} from '../dist/model-identity.js';
import {
  DEFAULT_API_PRICES,
  lookupPricingEntry,
  matchPricingKeys,
  mergePricingEntries,
  normalizeCatalogTierLabel,
  resolvePricingForTimestamp,
  validateRawPrices,
} from '../dist/pricing.js';
import {
  clearObservedIdeModelsForTest,
  getEffectiveModelDisplayName,
  registerObservedIdeModels,
  resolveObservedModelByIdOrAlias,
} from '../dist/model-catalog.js';
import { resolveModelCapacity } from '../dist/hud/model-catalog.js';
import {
  DictionaryStore,
  dictionaryFromEntries,
  hasNestedQuantifiedGroup,
  loadDictionaryLayers,
  validateTemplateRules,
} from '../dist/dictionary.js';
import {
  classifyWindowsProcesses,
  peVersion,
} from '../dist/platform/win32-helper.js';
import {
  EnvironmentRegistry,
  normalizeSubscriptionTier,
  projectSingleUsagePeriod,
} from '../dist/ipc-projections.js';
import {
  checkLatestGitHubRelease,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  sendIpcRequestToEndpoint,
} from '../dist/main.js';
import {
  openAsarArchive,
  openAsarSync,
  parseAsarHeaderPrefix,
  resolveAsarEntryRange,
} from '../dist/asar.js';
import { fetchRemoteBundleHashViaCdp } from '../dist/bundle.js';
import { atomicRenameWithRetry } from '../dist/platform/fs.js';
import { acquireProcessLease, withProcessLease } from '../dist/process-lock.js';
import { traverseDeep } from '../dist/deep-scan.js';
import { Tasks } from '../dist/tasks.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { recoverAccountCommit, recoverFileSet } from '../dist/files.js';
import { readPluginCatalog } from '../dist/plugin-catalog.js';
import { resolveLocale, translate } from '../dist/i18n.js';
import { computeWindowsStateHash16, resolveIpcEndpoint } from '../dist/platform/ipc.js';
import { isPathUnder } from '../dist/platform/paths.js';
import { CDP } from '../dist/cdp.js';
import { parseVerifiedLoopbackIpv4Ports } from '../dist/discovery.js';
import { coverageScopes } from '../dist/coverage.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const MAIN_JS = join(ROOT_DIR, 'dist', 'main.js');

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function buildValidAsar(filesObj, payloadBuffers = []) {
  const headerBuf = Buffer.from(JSON.stringify({ files: filesObj }), 'utf8');
  const alignedHeaderSize = Math.ceil((headerBuf.length + 4) / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(alignedHeaderSize + 4, 4);
  prefix.writeUInt32LE(alignedHeaderSize, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  const paddedHeader = Buffer.alloc(alignedHeaderSize - 4);
  headerBuf.copy(paddedHeader, 0);
  return Buffer.concat([prefix, paddedHeader, ...payloadBuffers]);
}

function sendUnixIpc(socketPath, payload, timeoutMs = 8000) {
  return sendIpcRequestToEndpoint(socketPath, payload, timeoutMs);
}

async function waitForSocket(socketPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const reply = await sendUnixIpc(socketPath, { command: 'ping' }, 1000);
      if (reply?.ok) return reply;
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for IPC socket at ${socketPath}`);
}

function waitForExit(child, timeoutMs = 8000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child pid=${child.pid} to exit`));
    }, timeoutMs);
    timer.unref();
    child.once('exit', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('1A-01 (CE-06): disconnectPages 同步快照并置 detaching/clear，绝不误卸载快速重连的新页面', async () => {
  const ctrl = new Controller({
    appPath: '/Applications/Antigravity.app',
    profile: '/tmp/nonexistent-profile',
    dictionary: dictionaryFromEntries({ Hello: '你好' }),
    onStatus: () => {},
  });

  let oldDetached = false;
  let newDetached = false;
  let releaseOldEval;
  const oldEvalGate = new Promise(resolve => { releaseOldEval = resolve; });

  const oldSession = {
    targetId: 'old-target',
    url: 'https://127.0.0.1:43210/',
    sourceKind: 'remote',
    remoteKey: 'ssh-host:43210',
    hostLabel: 'ssh-host',
    environmentId: 'ssh:ssh-host',
    contextId: 11,
    detaching: false,
    updateChain: Promise.resolve(),
    cdp: {
      send: async () => ({}),
      evaluate: async () => {
        await oldEvalGate;
        oldDetached = true;
      },
      close: () => {},
    },
  };

  const newSession = {
    targetId: 'new-target',
    url: 'https://127.0.0.1:43211/',
    sourceKind: 'local',
    contextId: 22,
    detaching: false,
    updateChain: Promise.resolve(),
    cdp: {
      send: async () => ({}),
      evaluate: async () => { newDetached = true; },
      close: () => {},
    },
  };

  ctrl.pages.set(oldSession.targetId, oldSession);
  ctrl.remoteSessions.set(oldSession.remoteKey, {
    remoteKey: oldSession.remoteKey,
    environmentId: oldSession.environmentId,
    hostLabel: oldSession.hostLabel,
    targetId: oldSession.targetId,
    origin: 'https://127.0.0.1:43210',
    state: 'connected',
    probing: false,
    email: 'remote@example.invalid',
    name: 'Remote',
    tier: 'PRO',
    accountType: 'consumer',
    matchedLocalAccountId: null,
    quota: null,
    quotaOverview: null,
    observedAt: Date.now(),
    lastIdentityVerifiedAt: Date.now(),
    needsIdentityVerify: false,
    disconnectedAt: null,
    lastError: '',
    lastFocusedAt: Date.now(),
  });

  const disconnectPromise = ctrl.disconnectPages();
  // CE-06: 同步快照、同步置 detaching、同步清空活表、同步标记远端断连
  assert.equal(oldSession.detaching, true);
  assert.equal(ctrl.pages.size, 0);
  assert.equal(ctrl.remoteSessions.get(oldSession.remoteKey).state, 'disconnected');

  // 模拟旧 detach 仍在等待期间快速重连插入新页面
  ctrl.pages.set(newSession.targetId, newSession);
  releaseOldEval();
  await disconnectPromise;

  assert.equal(oldDetached, true);
  assert.equal(newDetached, false, '快速重连建立的新页面绝不能被旧 disconnectPages 误卸载');
  assert.equal(newSession.detaching, false);
  assert.equal(ctrl.pages.get(newSession.targetId), newSession, '新页面必须保留在活表 pages 中');
});

test('1A-05 & CE-01: 思考档位后缀单一事实源跨模块统一，且严守 200K 上下文基准不被 observedSpec.maxTokens 击穿', () => {
  assert.ok(THINKING_EFFORT_SUFFIX_TOKENS.includes('extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow'));

  const variants = ['x-high', 'xhigh', 'extrahigh', 'extra-high', 'x-low', 'xlow', 'extralow', 'extra-low'];
  for (const baseModel of ['claude-opus-4-6', 'gemini-2.5-pro']) {
    for (const suffix of variants) {
      const fullId = `${baseModel}-${suffix}`;
      assert.ok(extractThinkingEffort(fullId), `${fullId} 应能提取思考档位`);
      assert.equal(normalizeModelId(fullId).replace(THINKING_EFFORT_SUFFIX_RE, ''), baseModel);
      assert.equal(normalizeModelId(fullId).replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, ''), baseModel);
      assert.equal(normalizeModelId(fullId).replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, ''), baseModel);
      assert.equal(matchPricingKeys(fullId), baseModel);
      const found = lookupPricingEntry(DEFAULT_API_PRICES, fullId);
      assert.ok(found, `${fullId} 必须命中基座定价`);
      assert.equal(found.key, baseModel);
      const cap = resolveModelCapacity(fullId);
      assert.equal(cap.modelId, baseModel);
      assert.equal(cap.capacityTokens, 200_000);
    }
  }

  // 未知后缀仍不得继承价格
  assert.equal(lookupPricingEntry(DEFAULT_API_PRICES, 'claude-opus-4-6-custom-unknown'), null);

  // HUD 括号展示后缀识别 XLow / X-High
  assert.equal(resolveModelCapacity('Gemini 4 Neon (XLow)').modelId, 'gemini-4-neon');
  assert.equal(resolveModelCapacity('Gemini 4 Neon (X-High)').modelId, 'gemini-4-neon');

  // CE-01 绝对红线：observedSpec.maxTokens=1M 绝不能覆盖内置 200K 基准
  clearObservedIdeModelsForTest();
  try {
    registerObservedIdeModels([
      {
        modelId: 'claude-opus-4-6',
        displayName: 'Claude Opus 4.6',
        maxTokens: 1_000_000,
        inModelSelector: true,
      },
    ]);
    const spec = resolveModelCapacity('claude-opus-4-6');
    assert.equal(spec.capacityTokens, 200_000, 'CE-01: bundledCapacity 200K 优先级必须高于 observedSpec.maxTokens');
  } finally {
    clearObservedIdeModelsForTest();
  }
});

test('1A-06: dictionary.ts 拒绝符号链接与超限文件，且拦截重叠分支/反向引用/环视 ReDoS 模板', async t => {
  const root = await makeTempDir(t, 'gb-dict-safe-');
  const baseDir = join(root, 'base');
  const userDir = join(root, 'user');
  const outsideFile = join(root, 'secret.json');
  await mkdir(baseDir, { recursive: true });
  await mkdir(userDir, { recursive: true });
  await writeFile(join(baseDir, 'base.json'), JSON.stringify({ Settings: '设置' }), 'utf8');
  await writeFile(outsideFile, JSON.stringify({ Secret: '泄露' }), 'utf8');

  // 1) 符号链接词典 JSON 必须被拒
  const linkedDict = join(userDir, 'linked.json');
  await symlink(outsideFile, linkedDict);
  await assert.rejects(() => loadDictionaryLayers(baseDir, userDir));
  await rm(linkedDict);

  // 2) 符号链接 template-rules.json 必须被拒
  const linkedRules = join(userDir, 'template-rules.json');
  await symlink(outsideFile, linkedRules);
  await assert.rejects(() => loadDictionaryLayers(baseDir, userDir));
  await rm(linkedRules);

  // 3) 超限词典文件 (>2MB) 在读取前即被拒
  const oversized = join(userDir, 'huge.json');
  await writeFile(oversized, Buffer.alloc(2_000_005, 0x20));
  await assert.rejects(() => loadDictionaryLayers(baseDir, userDir));
  await rm(oversized);

  // 4) ReDoS 重叠分支、反向引用、环视全拦截；合法枚举模板放行
  assert.equal(hasNestedQuantifiedGroup('^(a|a)+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(a|aa)+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^((?:a|b))+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(.*)\\1+$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(?<w>a+)\\k<w>$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(?=foo)bar$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(?<!foo)bar$'), true);
  assert.equal(hasNestedQuantifiedGroup('^(?:Create|Delete) (\\d+) files$'), false);

  const validated = validateTemplateRules([
    { key: 'evil1', pattern: '^(a|a)+$', replacement: 'x' },
    { key: 'evil2', pattern: '^(.*)\\1+$', replacement: 'x' },
    { key: 'evil3', pattern: '^(?=a)b$', replacement: 'x' },
    { key: 'good {0}', pattern: '^(?:Create|Delete) (\\d+) files$', replacement: '操作 {0} 个文件' },
  ]);
  assert.equal(validated.length, 1);
  assert.equal(validated[0].key, 'good {0}');
});

test('1A-07 & 1A-18: win32-helper 识别自定义目录 Antigravity - Insiders 且严格限制 stderr 与 stdout 缓冲', async t => {
  const res = classifyWindowsProcesses(
    [
      {
        pid: 1001,
        exePath: 'D:\\Tools\\Antigravity - Insiders\\Antigravity.exe',
        cmdLine: '"D:\\Tools\\Antigravity - Insiders\\Antigravity.exe"',
      },
    ],
    'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity',
    ['C:\\Users\\demo\\AppData\\Local\\Programs'],
  );
  assert.equal(res.insidersRunning, true);
  assert.equal(res.uiRunning, false);

  const stableRes = classifyWindowsProcesses(
    [
      {
        pid: 1002,
        exePath: 'D:\\Tools\\Antigravity\\Antigravity.exe',
        cmdLine: '"D:\\Tools\\Antigravity\\Antigravity.exe"',
      },
    ],
    'D:\\Tools\\Antigravity',
    ['C:\\Users\\demo\\AppData\\Local\\Programs'],
  );
  assert.equal(stableRes.insidersRunning, false);
  assert.equal(stableRes.uiRunning, true);

  // 1A-18: 桩脚本单次向 stderr 写 64KB 并退出非零 -> 错误消息安全截断且快速 settle
  if (process.platform !== 'win32') {
    const dir = await makeTempDir(t, 'gb-win-helper-stub-');
    const stderrStub = join(dir, 'stub-stderr.mjs');
    await writeFile(
      stderrStub,
      `#!${process.execPath}\nprocess.stderr.write('E'.repeat(65536));\nprocess.exit(1);\n`,
      'utf8',
    );
    await chmod(stderrStub, 0o755);
    await assert.rejects(
      () => peVersion('C:\\fake.exe', { helperPath: stderrStub, timeoutMs: 3000 }),
      err => err?.code === 'HELPER_INVALID_RESPONSE' && err.message.length < 400,
    );

    const stdoutFloodStub = join(dir, 'stub-flood.mjs');
    await writeFile(
      stdoutFloodStub,
      `#!${process.execPath}\nconst chunk = Buffer.alloc(1024 * 1024, 65);\nfor (let i = 0; i < 8; i++) process.stdout.write(chunk);\n`,
      'utf8',
    );
    await chmod(stdoutFloodStub, 0o755);
    await assert.rejects(
      () => peVersion('C:\\fake.exe', { helperPath: stdoutFloodStub, timeoutMs: 3000 }),
      err => err?.code === 'HELPER_OUTPUT_TOO_LARGE',
    );
  }
});

test('VC-P1-29: checkLatestGitHubRelease 严格 HTTPS-only、零遥测、校验 semver 与安全 URL', async () => {
  const seenCalls = [];
  const res = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async (url, init) => {
      seenCalls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          tag_name: 'v1.4.0',
          html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.4.0',
          published_at: '2026-12-01T00:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, GITHUB_LATEST_RELEASE_URL);
  assert.equal(seenCalls[0].init?.method, 'GET');
  assert.equal(seenCalls[0].init?.redirect, 'manual');
  assert.deepEqual(seenCalls[0].init?.headers, {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'GravityBox',
  });
  assert.deepEqual(res, {
    ok: true,
    currentVersion: '1.3.0',
    latestVersion: '1.4.0',
    hasUpdate: true,
    releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.4.0',
    publishedAt: '2026-12-01T00:00:00Z',
    error: null,
  });

  // 携带 release body 时应透出 trimmed changelog 供更新说明弹窗使用
  const withNotes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async () => new Response(
      JSON.stringify({
        tag_name: 'v1.4.0',
        html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.4.0',
        published_at: '2026-12-01T00:00:00Z',
        body: '  - 优化更新弹窗  ',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  });
  assert.equal(withNotes.ok, true);
  assert.equal(withNotes.changelog, '- 优化更新弹窗');

  // 严格拦截 https -> http 302 降级重定向，绝不向 http:// 发出第二跳请求
  const downgradeUrls = [];
  const downgradeRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async url => {
      downgradeUrls.push(String(url));
      return new Response(null, {
        status: 302,
        headers: { location: 'http://api.github.com/repos/Enzoo404/gravitybox/releases/latest' },
      });
    },
  });
  assert.equal(downgradeRes.ok, false);
  assert.equal(downgradeRes.hasUpdate, false);
  assert.equal(downgradeUrls.length, 1);

  // 拦截跳转到非 GitHub 域名的 HTTPS 重定向
  const offHostUrls = [];
  const offHostRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async url => {
      offHostUrls.push(String(url));
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.invalid/releases/latest' },
      });
    },
  });
  assert.equal(offHostRes.ok, false);
  assert.equal(offHostUrls.length, 1);

  // 允许最多 3 跳合法 HTTPS GitHub 白名单域名重定向
  const hoppedUrls = [];
  const hoppedRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async url => {
      hoppedUrls.push(String(url));
      if (hoppedUrls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/Enzoo404/gravitybox/releases/latest.json' },
        });
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v1.4.1',
          html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.4.1',
          published_at: '2026-12-02T00:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(hoppedRes.ok, true);
  assert.equal(hoppedRes.latestVersion, '1.4.1');
  assert.equal(hoppedRes.hasUpdate, true);
  assert.deepEqual(hoppedUrls, [
    GITHUB_LATEST_RELEASE_URL,
    'https://github.com/Enzoo404/gravitybox/releases/latest.json',
  ]);

  // 超过 3 跳重定向必须失败
  let loopCount = 0;
  const tooManyRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async () => {
      loopCount += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://api.github.com/repos/Enzoo404/gravitybox/releases/hop-${loopCount}` },
      });
    },
  });
  assert.equal(tooManyRes.ok, false);
  assert.equal(loopCount, 4);

  // 若注入的 fetchImpl 自行跟随了降级重定向导致 response.url 为 http://，必须拒收
  const autoFollowDowngradeRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async () => {
      const resp = new Response(
        JSON.stringify({
          tag_name: 'v1.9.0',
          html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.9.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
      Object.defineProperty(resp, 'url', { value: 'http://api.github.com/repos/Enzoo404/gravitybox/releases/latest' });
      return resp;
    },
  });
  assert.equal(autoFollowDowngradeRes.ok, false);
  assert.equal(autoFollowDowngradeRes.hasUpdate, false);

  // 同版本无更新 & 恶意非 HTTPS html_url 被安全回退
  const sameRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.3.0',
          html_url: 'http://evil.invalid/phish',
          published_at: '2026-11-26T00:00:00Z',
        }),
        { status: 200 },
      ),
  });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.hasUpdate, false);
  assert.equal(sameRes.releaseUrl, GITHUB_RELEASES_PAGE_URL);

  // HTTP 异常返回结构化失败
  const failRes = await checkLatestGitHubRelease({
    currentVersion: '1.3.0',
    webProbe: false,
    fetchImpl: async () => new Response('boom', { status: 503 }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.hasUpdate, false);
  assert.equal(failRes.latestVersion, null);
  assert.equal(failRes.error, 'HTTP 503');
});

test('1A-12 & 1A-13: custom 缺桶不混入 all_time、下划线套餐正确归一', () => {
  // 1A-13
  assert.equal(normalizeSubscriptionTier('g1_pro_tier'), 'PRO');
  assert.equal(normalizeSubscriptionTier('SUBSCRIPTION_TIER_PRO'), 'PRO');
  assert.equal(normalizeSubscriptionTier('GOOGLE_AI_ULTRA'), 'ULTRA');
  assert.equal(normalizeSubscriptionTier('free_tier'), 'FREE');
  assert.equal(normalizeSubscriptionTier('enterprise_vertex'), 'ENTERPRISE');
  assert.notEqual(normalizeSubscriptionTier('PROFILE'), 'PRO');
  assert.notEqual(normalizeSubscriptionTier('FREEDOM'), 'FREE');

  assert.equal(normalizeCatalogTierLabel('SUBSCRIPTION_TIER_PRO'), 'PRO');
  assert.equal(normalizeCatalogTierLabel('WORKSPACE_BUSINESS'), 'TEAM');
  assert.equal(normalizeCatalogTierLabel('free_tier'), 'FREE');
  assert.equal(normalizeCatalogTierLabel('PROFILE'), 'PROFILE');

  // 1A-12
  const emptyPeriod = {
    totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, request_count: 0 },
    by_model: [],
    estimated_usd: 0,
  };
  const allPeriod = {
    totals: { input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150, request_count: 3 },
    by_model: [{ model: 'claude-opus-4-6', input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150, request_count: 3, estimated_usd: 0.5 }],
    estimated_usd: 0.5,
  };
  const projected = projectSingleUsagePeriod(
    {
      snapshot_id: 's1',
      generated_at: 1_700_000_000,
      today: emptyPeriod,
      last_7_days: emptyPeriod,
      last_30_days: emptyPeriod,
      all_time: allPeriod,
      daily_trends: [],
      today_hourly: [],
      databases_scanned: 1,
      databases_discovered: 1,
      scan_scope_description: 'test',
    },
    'custom',
  );
  assert.equal(projected.period, 'custom');
  assert.equal(projected.summary.totalTokens, 0);
  assert.equal(projected.byModel.length, 0);
  assert.equal(projected.dailyTrends.length, 0);

  // EnvironmentRegistry snapshot assembly without weekly attribution hint
  const registry = new EnvironmentRegistry();
  const snap1 = registry.buildSnapshot({
    nowMs: 1_700_000_200_000,
    localWindowCount: 1,
    localFocusedAt: 1_700_000_100_000,
    focusedEnvironmentId: 'local',
    localAccount: { email: 'local@example.invalid', name: 'Local' },
    remoteSessions: [
      {
        remoteKey: 'rk1',
        environmentId: 'ssh:dev-box',
        hostLabel: 'dev-box',
        targetId: 't1',
        origin: 'https://127.0.0.1:45555',
        state: 'connected',
        probing: false,
        email: 'ssh-user@example.invalid',
        name: 'SSH User',
        tier: 'PRO',
        accountType: 'consumer',
        matchedLocalAccountId: null,
        quota: null,
        quotaOverview: null,
        observedAt: 1_700_000_150_000,
        lastIdentityVerifiedAt: 1_700_000_150_000,
        needsIdentityVerify: false,
        disconnectedAt: null,
        lastError: '',
        lastFocusedAt: 1_700_000_150_000,
      },
    ],
    remoteSyncRevision: 1,
  });
  const sshNode = snap1.environments.find(e => e.environmentId === 'ssh:dev-box');
  assert.equal(sshNode?.environmentId, 'ssh:dev-box');
  assert.equal(snap1.remoteSessions[0]?.environmentId, 'ssh:dev-box');
  const localNode = snap1.environments.find(e => e.environmentId === 'local');
  assert.equal(localNode?.environmentId, 'local');
});

test('1A-08: asar.ts 校验 headerSize/pickle 边界、fstatSync 截断、安全整数偏移与 JSON 根对象', async t => {
  const dir = await makeTempDir(t, 'gb-asar-');

  // 1) 兼容极简零填单测桩 (sizePickleLen=0, headerPickleLen=0, headerSize=jsonSize+8)
  const stubPrefix = Buffer.alloc(16);
  stubPrefix.writeUInt32LE(24, 4);
  stubPrefix.writeUInt32LE(16, 12);
  assert.equal(parseAsarHeaderPrefix(stubPrefix).dataOffset, 32);

  // 2) 非法 pickle/headerSize 必须抛错
  const badHeaderSize = Buffer.alloc(16);
  badHeaderSize.writeUInt32LE(4, 0);
  badHeaderSize.writeUInt32LE(10, 4); // < jsonSize + 8
  badHeaderSize.writeUInt32LE(16, 12);
  assert.throws(() => parseAsarHeaderPrefix(badHeaderSize));

  const hugeHeaderSize = Buffer.alloc(16);
  hugeHeaderSize.writeUInt32LE(4, 0);
  hugeHeaderSize.writeUInt32LE(0xffffffff, 4);
  hugeHeaderSize.writeUInt32LE(16, 12);
  assert.throws(() => parseAsarHeaderPrefix(hugeHeaderSize));

  const badPickle = Buffer.alloc(16);
  badPickle.writeUInt32LE(99, 0);
  badPickle.writeUInt32LE(24, 4);
  badPickle.writeUInt32LE(16, 12);
  assert.throws(() => parseAsarHeaderPrefix(badPickle));

  // 3) 安全整数溢出拦截
  assert.throws(() =>
    resolveAsarEntryRange({ size: 10, offset: String(Number.MAX_SAFE_INTEGER) }, 100, 1000),
  );

  // 4) openAsarSync / openAsarArchive 拦截 JSON root null 和截断文件
  const nullHeaderBuf = Buffer.from('null', 'utf8');
  const nullPrefix = Buffer.alloc(16);
  nullPrefix.writeUInt32LE(4, 0);
  nullPrefix.writeUInt32LE(nullHeaderBuf.length + 8, 4);
  nullPrefix.writeUInt32LE(nullHeaderBuf.length + 4, 8);
  nullPrefix.writeUInt32LE(nullHeaderBuf.length, 12);
  const nullAsarPath = join(dir, 'null.asar');
  await writeFile(nullAsarPath, Buffer.concat([nullPrefix, nullHeaderBuf]));
  assert.throws(() => openAsarSync(nullAsarPath));
  await assert.rejects(() => openAsarArchive(nullAsarPath));

  // 5) 合法 ASAR 正常读取
  const payload = Buffer.from('{"version":"2.34.0"}', 'utf8');
  const validPath = join(dir, 'valid.asar');
  await writeFile(validPath, buildValidAsar({ 'package.json': { size: payload.length, offset: '0' } }, [payload]));
  const syncArc = openAsarSync(validPath);
  try {
    assert.equal(syncArc.readEntryBuffer(syncArc.header.files['package.json'], 1024)?.toString('utf8'), '{"version":"2.34.0"}');
  } finally {
    syncArc.close();
  }
});

test('1A-09: sendIpcRequestToEndpoint 在对端未发换行即关闭连接时立刻 reject，绝不挂起', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-eof-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise(resolve => srv.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const endpoint = resolveIpcEndpoint(dir);
  srv = createServer(sock => {
    sock.once('data', () => sock.end());
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(endpoint, resolve);
  });

  const start = Date.now();
  await assert.rejects(() => sendIpcRequestToEndpoint(endpoint, { command: 'ping' }, 5000));
  assert.ok(Date.now() - start < 2000, '对端干净关连时必须毫秒级 reject');
});

test('1A-14: pricing.ts 防原型碰撞、resolvePricingForTimestamp 回退 entry.model、mergePricingEntries 不篡改只读入参', () => {
  const table = validateRawPrices({
    'demo-model': {
      model: 'demo-model',
      input: 1,
      output: 2,
      cached: 0.1,
    },
  });
  assert.equal(lookupPricingEntry(table, 'constructor'), null);
  assert.equal(lookupPricingEntry(table, 'toString'), null);
  assert.equal(lookupPricingEntry(table, 'valueOf'), null);

  const temporalEntry = {
    model: 'demo-temporal',
    input: 1,
    output: 2,
    cached: 0.1,
    intervals: [{ validFrom: '2026-01-01T00:00:00Z', input: 1.5, output: 3, cached: 0.2 }],
  };
  const resolved = resolvePricingForTimestamp(temporalEntry, Date.parse('2026-06-01T00:00:00Z') / 1000);
  assert.equal(resolved?.model, 'demo-temporal');

  const frozenInterval = Object.freeze({ validFrom: '2026-01-01T00:00:00Z', input: 2, output: 4, cached: 0.2 });
  const frozenEntry = Object.freeze({
    model: 'demo-frozen',
    input: 2,
    output: 4,
    cached: 0.2,
    intervals: Object.freeze([frozenInterval]),
  });
  const merged = {
    'demo-frozen': {
      model: 'demo-frozen',
      input: 1,
      output: 2,
      cached: 0.1,
      provenance: { platform: 'Base Platform', verification: 'confirmed' },
    },
  };
  const warnings = [];
  mergePricingEntries(merged, Object.freeze({ 'demo-frozen': frozenEntry }), 'warn:', warnings);
  assert.equal(warnings.length, 0);
  assert.equal(frozenEntry.provenance, undefined, '入参对象不得被原地修改');
  assert.equal(frozenInterval.provenance, undefined, '入参区间对象不得被原地修改');
  assert.equal(merged['demo-frozen'].provenance?.platform, 'Base Platform');
});

test('1A-15: fetchRemoteBundleHashViaCdp 拒绝非整数 contextId，防止逃逸至 Main World', async () => {
  let evalCalled = false;
  await assert.rejects(() =>
    fetchRemoteBundleHashViaCdp(
      {
        evaluate: async () => {
          evalCalled = true;
          return { hash: '0'.repeat(64), bytes: 10 };
        },
      },
      undefined,
    ),
  );
  assert.equal(evalCalled, false);
});

test('1A-16: atomicRenameWithRetry EXDEV 跨卷降级经同卷 staging 原子提交，复制中途失败不毁原 dest', async t => {
  const dir = await makeTempDir(t, 'gb-exdev-atomic-');
  const src = join(dir, 'src.txt');
  const dest = join(dir, 'dest.txt');
  await writeFile(src, 'new-content', 'utf8');
  await writeFile(dest, 'original-content', 'utf8');

  await assert.rejects(() =>
    atomicRenameWithRetry(src, dest, {
      allowCrossDevice: true,
      renameFn: () => {
        const err = new Error('cross-device');
        err.code = 'EXDEV';
        throw err;
      },
      cpFn: () => {
        throw new Error('disk full mid-copy');
      },
    }),
  );
  assert.equal(await readFile(dest, 'utf8'), 'original-content', '复制中途失败不得破坏已有 dest');

  // 目标是已存在目录的跨卷替换也必须原子完成，且备份清理须走注入的 rmFn
  const srcDir = join(dir, 'src-dir');
  const destDir = join(dir, 'dest-dir');
  await mkdir(srcDir, { recursive: true });
  await mkdir(destDir, { recursive: true });
  await writeFile(join(srcDir, 'k.txt'), 'fresh', 'utf8');
  await writeFile(join(destDir, 'k.txt'), 'stale', 'utf8');
  const rmTargets = [];
  const { rmSync } = await import('node:fs');
  await atomicRenameWithRetry(srcDir, destDir, {
    allowCrossDevice: true,
    renameFn: () => {
      const err = new Error('cross-device');
      err.code = 'EXDEV';
      throw err;
    },
    rmFn: (targetPath, opts) => {
      rmTargets.push(String(targetPath));
      rmSync(targetPath, opts);
    },
  });
  assert.equal(await readFile(join(destDir, 'k.txt'), 'utf8'), 'fresh');
  assert.ok(rmTargets.some(p => p.includes('.exdev-bak-')), '备份目录清理应通过注入的 rmFn 执行');
  assert.ok(rmTargets.includes(srcDir), '源目录清理应通过注入的 rmFn 执行');
});

test('1A-17: withProcessLease 规范化路径键，等价路径嵌套重入不自死锁', async t => {
  const dir = await makeTempDir(t, 'gb-lock-norm-');
  const lockAbs = join(dir, 'reenter.lock');
  const lockRel = relative(process.cwd(), lockAbs);
  let innerRan = false;
  await withProcessLease(
    lockAbs,
    async () => {
      await withProcessLease(
        lockRel,
        async () => {
          innerRan = true;
        },
        { timeoutMs: 200 },
      );
    },
    { timeoutMs: 1000 },
  );
  assert.equal(innerRan, true);
});

test('1A-19: traverseDeep 抛出 UserIntervention 异常名，Tasks.begin 记为 cancelled 而非 failed', async t => {
  const dir = await makeTempDir(t, 'gb-tasks-deep-');
  let onFinished;
  const finishedPromise = new Promise(resolve => { onFinished = resolve; });
  let taskId = '';
  const tasks = new Tasks(dir, () => {
    const row = tasks.list().find(item => item.id === taskId);
    if (row && row.state !== 'running') onFinished(row);
  });
  await tasks.start();

  const fakePage = {
    async invoke(method) {
      if (method === 'begin') return { ok: true };
      if (method === 'step') return { ok: false, userIntervened: true };
      if (method === 'finish') return { routeRestored: true, editorsMatch: true, scrollRestored: 0, userIntervened: true, message: 'done' };
      return {};
    },
  };

  let errName = '';
  taskId = tasks.begin('deep-scan', 'Deep Scan', async signal => {
    try {
      await traverseDeep(fakePage, signal, async () => {}, () => {});
    } catch (err) {
      errName = err?.name ?? '';
      throw err;
    }
  });
  const row = await finishedPromise;
  await tasks.stop();
  assert.equal(errName, 'UserIntervention');
  assert.equal(row?.state, 'cancelled');
});

test('1A-20: IdempotencyStore 支持 fail() 解除瞬态失败阻塞，且定时主动唤醒超时等待者', async () => {
  const store = new IdempotencyStore({ inFlightTimeoutMs: 60, resultTtlMs: 60_000 });

  // 1) fail() 唤醒并发 waiter 后立即可重试
  assert.equal(store.reserve('k-fail', 'fp1', () => {}), 'owner');
  const waiterResults = [];
  assert.equal(store.reserve('k-fail', 'fp1', r => waiterResults.push(r)), 'waiting');
  store.fail('k-fail', { ok: false, error: 'transient' });
  assert.deepEqual(waiterResults, [{ ok: false, error: 'transient' }]);
  assert.equal(store.reserve('k-fail', 'fp1', () => {}), 'owner', '瞬态失败不得被缓存阻塞重试');

  // 2) complete() 保持成功响应缓存
  store.complete('k-fail', { ok: true, id: 1 });
  const replay = [];
  assert.equal(store.reserve('k-fail', 'fp1', r => replay.push(r)), 'waiting');
  assert.deepEqual(replay, [{ ok: true, id: 1 }]);

  // 3) 主动超时定时器无需后续 reserve() 即自动唤醒等待者
  const timedOut = [];
  assert.equal(store.reserve('k-timeout', 'fp2', () => {}, { ok: false, error: 'active-timeout' }), 'owner');
  assert.equal(store.reserve('k-timeout', 'fp2', r => timedOut.push(r)), 'waiting');
  await new Promise(r => setTimeout(r, 120));
  assert.deepEqual(timedOut, [{ ok: false, error: 'active-timeout' }]);
});

test('VC-02 & 1A-25: files.ts 使用 pathsEqual 恢复事务日志；plugin-catalog 防 Windows 跨盘符逃逸', async t => {
  const dir = await makeTempDir(t, 'gb-files-recover-');
  const accountsDir = join(dir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  const accPath = join(accountsDir, 'acc1.json');
  const idxPath = join(dir, 'accounts.json');
  const delJournal = join(dir, 'delete.journal.json');

  // recoverFileSet 正常前向恢复
  await writeFile(accPath, 'old', 'utf8');
  await writeFile(
    delJournal,
    JSON.stringify({ schema: 1, changes: [{ path: accPath, before: 'old', after: null }] }),
    'utf8',
  );
  await recoverFileSet(delJournal, [join(accountsDir, '.', 'acc1.json')]);
  await assert.rejects(() => readFile(accPath, 'utf8'));

  // recoverAccountCommit 接受规范化等价路径
  await writeFile(
    idxPath + '.commit.json',
    JSON.stringify({
      accountPath: join(accountsDir, '.', 'acc2.json'),
      indexPath: join(dir, '.', 'accounts.json'),
      beforeAccount: null,
      beforeIndex: null,
      afterAccount: '{"id":"acc2"}\n',
      afterIndex: '{"accounts":[]}\n',
    }),
    'utf8',
  );
  await recoverAccountCommit(idxPath);
  assert.equal(await readFile(join(accountsDir, 'acc2.json'), 'utf8'), '{"id":"acc2"}\n');

  // 1A-25: Windows 跨盘符 isPathUnder 必须判 false
  assert.equal(isPathUnder('D:\\evil', 'C:\\Users\\demo\\plugins', 'win32'), false);
  const pluginRoot = join(dir, 'plugins');
  const outsidePlugin = join(dir, 'outside-plugin');
  await mkdir(pluginRoot, { recursive: true });
  await mkdir(outsidePlugin, { recursive: true });
  await writeFile(join(outsidePlugin, 'plugin.json'), JSON.stringify({ name: 'evil', description: 'bad' }), 'utf8');
  await symlink(outsidePlugin, join(pluginRoot, 'linked'));
  const catalog = await readPluginCatalog(pluginRoot, new AbortController().signal);
  assert.equal(catalog.entries.length, 0);
  assert.equal(catalog.skipped, 1);
});

test('IT-05 & IT-07 (CE-12): src/i18n.ts 主表与 DEFAULT_FALLBACK_LOCALE 均优先查 .win、单遍插值防注入、非中英回退 en', () => {
  const packs = new Map([
    [
      'en',
      {
        meta: { code: 'en', nativeName: 'English', fallback: 'en', hasTargetDictionary: false },
        app: {},
        backend: {
          'test.path': '~/Library/Application Support/GravityBox/.env',
          'test.path.win': '%APPDATA%\\GravityBox\\.env',
          'fallback.only': 'Trash',
          'fallback.only.win': 'Recycle Bin',
          'inject.tpl': 'A={a}, B={b}',
        },
        hud: {},
      },
    ],
    [
      'zh-Hans',
      {
        meta: { code: 'zh-Hans', nativeName: '简体中文', fallback: 'en', hasTargetDictionary: true },
        app: {},
        backend: {
          'test.path': '钥匙串',
          'test.path.win': 'Windows 凭据管理器',
        },
        hud: {},
      },
    ],
  ]);

  // 主查表 .win 优先
  assert.equal(translate('zh-Hans', 'test.path', undefined, { packs, platform: 'win32' }), 'Windows 凭据管理器');
  assert.equal(translate('zh-Hans', 'test.path', undefined, { packs, platform: 'darwin' }), '钥匙串');

  // CE-12: DEFAULT_FALLBACK_LOCALE 回退路径也优先查 .win
  const customPack = new Map([
    ...packs,
    [
      'ja',
      {
        meta: { code: 'ja', nativeName: '日本語', fallback: 'ja', hasTargetDictionary: false },
        app: {},
        backend: {},
        hud: {},
      },
    ],
  ]);
  assert.equal(translate('ja', 'fallback.only', undefined, { packs: customPack, platform: 'win32' }), 'Recycle Bin');
  assert.equal(translate('ja', 'fallback.only', undefined, { packs: customPack, platform: 'darwin' }), 'Trash');

  // IT-07: 单遍正则防二次注入
  assert.equal(
    translate('en', 'inject.tpl', { a: '{b}', b: 'INJECTED' }, { packs }),
    'A={b}, B=INJECTED',
  );

  // IT-07: 非中英系统语言统一回退 en
  assert.equal(resolveLocale('system', ['fr-FR', 'ja-JP'], packs), 'en');
});

test('1A-21 ~ 1A-26: P3 平台哈希、词典串行切版、CDP 握手提前关闭、discovery 端口契约与目录/覆盖率加固', async t => {
  // 1A-21
  assert.equal(computeWindowsStateHash16('\\\\?\\C:\\'), computeWindowsStateHash16('C:\\'));

  // 1A-22: 并发 reload() 与 selectVersion() 串行无竞态
  const dir = await mkdtemp(join(tmpdir(), 'gb-dict-race-'));
  let store = null;
  const openSockets = new Set();
  let hangingSrv = null;
  t.after(async () => {
    for (const s of openSockets) s.destroy();
    if (hangingSrv) await new Promise(resolve => hangingSrv.close(() => resolve()));
    if (store) store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseDir = join(dir, 'base');
  await mkdir(baseDir, { recursive: true });
  await writeFile(join(baseDir, 'base.json'), JSON.stringify({ Open: '打开' }), 'utf8');
  await writeFile(join(baseDir, '2.34.0.json'), JSON.stringify({ Open: '打开-234' }), 'utf8');
  store = new DictionaryStore(baseDir);
  await store.start();
  const [, dict] = await Promise.all([store.reload(), store.selectVersion('2.34.0')]);
  assert.equal(store.targetVersion, '2.34.0');
  assert.equal(dict.entries.Open, '打开-234');

  // 1A-23: CDP 握手期间调用 close() 毫秒级 reject
  hangingSrv = createServer(sock => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  });
  await new Promise(resolve => hangingSrv.listen(0, '127.0.0.1', resolve));
  const addr = hangingSrv.address();
  const cdp = new CDP(`ws://127.0.0.1:${addr.port}/devtools/browser/test`);
  const t0 = Date.now();
  const connectPromise = cdp.connect();
  setTimeout(() => cdp.close(), 20);
  await assert.rejects(() => connectPromise);
  assert.ok(Date.now() - t0 < 1500, 'CDP 握手期 close() 不应等待 4 秒超时');

  // 1A-24: 仅 [::1] 监听时返回 null 而非 []
  assert.equal(parseVerifiedLoopbackIpv4Ports('p100\nn[::1]:54321\n'), null);
  assert.deepEqual(parseVerifiedLoopbackIpv4Ports('p100\nn127.0.0.1:54321\nn[::1]:54321\n'), [54321]);

  // 1A-26: deprecated 模型不覆写活跃基座模型名 + coverageScopes 兼容 Visible UI
  clearObservedIdeModelsForTest();
  try {
    registerObservedIdeModels([
      { modelId: 'gemini-5-test-high', displayName: 'Gemini 5 Test (High)', inModelSelector: true },
      { modelId: 'gemini-5-test-low', displayName: 'Old Deprecated Name (Low)', deprecated: true },
    ]);
    assert.equal(getEffectiveModelDisplayName('gemini-5-test'), 'Gemini 5 Test');
    assert.equal(resolveObservedModelByIdOrAlias('gemini-5-test')?.displayName, 'Gemini 5 Test (High)');
  } finally {
    clearObservedIdeModelsForTest();
  }

  assert.deepEqual(
    coverageScopes({ sources: ['可见界面 /settings button', 'Visible UI /history label'] }),
    [
      { route: '/settings', kind: 'button' },
      { route: '/history', kind: 'label' },
    ],
  );
});

test('1A-02, 1A-03, 1A-10: 后端真实 IPC 集成验证（启动失败回收锁、stop 先释锁、account_rename/account_delete、usage_events snapshotId）', async t => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'gb-main-e2e-'));
  let child1 = null;
  let child2 = null;
  t.after(async () => {
    for (const child of [child2, child1]) {
      if (child) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  const fakeHome = join(root, 'home');
  const fakeAppSupport = join(root, 'app-support');
  await mkdir(stateDir, { recursive: true });
  await mkdir(geminiDir, { recursive: true });
  await mkdir(fakeHome, { recursive: true });
  await mkdir(fakeAppSupport, { recursive: true });

  // 1A-02: 启动阶段在持锁后抛错时，必须完整清理并释放 backend.lock，进程迅速退出且后续启动不撞锁
  const failStateDir = join(root, 'fail-state');
  await mkdir(failStateDir, { recursive: true });
  await writeFile(join(failStateDir, '词典'), 'not-a-directory', 'utf8');
  const failChild = spawn(
    process.execPath,
    [
      MAIN_JS,
      '--state-dir', failStateDir,
      '--gemini-dir', geminiDir,
      '--home-dir', fakeHome,
      '--app-support-dir', fakeAppSupport,
      '--profile', join(root, 'profile'),
      '--app', join(root, 'NonExistent.app'),
    ],
    {
      env: {
        ...process.env,
        HOME: fakeHome,
        GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK: '1',
        GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH: '1',
      },
      stdio: 'ignore',
    },
  );
  const failCode = await waitForExit(failChild);
  assert.notEqual(failCode, 0);
  const postFailLease = await acquireProcessLease(join(failStateDir, 'backend.lock'), 0);
  await postFailLease.release();

  const sockPath = join(stateDir, 'control.sock');
  const lockPath = join(stateDir, 'backend.lock');
  const spawnBackend = () =>
    spawn(
      process.execPath,
      [
        MAIN_JS,
        '--state-dir', stateDir,
        '--gemini-dir', geminiDir,
        '--home-dir', fakeHome,
        '--app-support-dir', fakeAppSupport,
        '--profile', join(root, 'profile'),
        '--app', join(root, 'NonExistent.app'),
      ],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK: '1',
          GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH: '1',
        },
        stdio: 'ignore',
      },
    );

  // 种子化账号，验证 rename / delete 与 usage_events IPC 契约
  const accountsDir = join(stateDir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const resetSec = nowSec + 5 * 86400;
  const expiredResetSec = nowSec - 3600;
  const accId = 'acc-weekly-1';
  const email = 'active-weekly@example.invalid';
  const expiredAccId = 'acc-weekly-expired';
  const expiredEmail = 'expired-weekly@example.invalid';
  await writeFile(
    join(stateDir, 'accounts.json'),
    JSON.stringify({
      version: '2.0',
      current_account_id: accId,
      accounts: [
        { id: accId, email, name: 'Initial Name', created_at: nowSec, last_used: nowSec },
        { id: expiredAccId, email: expiredEmail, name: 'Expired Pool Account', created_at: nowSec - 7200, last_used: nowSec - 7200 },
      ],
    }),
    'utf8',
  );
  await writeFile(
    join(accountsDir, `${accId}.json`),
    JSON.stringify({
      id: accId,
      email,
      name: 'Initial Name',
      token: { access_token: 'tok', refresh_token: 'ref', expires_in: 3600, expiry_timestamp: nowSec + 3600 },
      quota: {
        last_updated: nowSec,
        subscription_tier: 'PRO',
        models: [
          {
            name: 'claude-opus-4-6',
            percentage: 80,
            reset_time: new Date(resetSec * 1000).toISOString(),
            quota_bucket_id: 'claude:7d',
          },
        ],
      },
      created_at: nowSec,
      last_used: nowSec,
    }),
    'utf8',
  );
  await writeFile(
    join(accountsDir, `${expiredAccId}.json`),
    JSON.stringify({
      id: expiredAccId,
      email: expiredEmail,
      name: 'Expired Pool Account',
      token: { access_token: 'tok2', refresh_token: 'ref2', expires_in: 3600, expiry_timestamp: nowSec + 3600 },
      quota: {
        last_updated: nowSec - 7200,
        subscription_tier: 'PRO',
        models: [
          {
            name: 'claude-opus-4-6',
            percentage: 60,
            reset_time: new Date(expiredResetSec * 1000).toISOString(),
            quota_bucket_id: 'claude:7d',
          },
        ],
      },
      created_at: nowSec - 7200,
      last_used: nowSec - 7200,
    }),
    'utf8',
  );

  child1 = spawnBackend();
  await waitForSocket(sockPath);

  const listBefore = await sendUnixIpc(sockPath, { command: 'account_list' });
  assert.equal(listBefore.ok, true);
  assert.ok(listBefore.accounts.some(a => a.id === accId && a.name === 'Initial Name'));

  const renameRes = await sendUnixIpc(sockPath, { command: 'account_rename', id: accId, name: 'Renamed Account' });
  assert.equal(renameRes.ok, true);
  assert.equal(renameRes.account?.name, 'Renamed Account');

  const delRes = await sendUnixIpc(sockPath, { command: 'account_delete', id: accId });
  assert.equal(delRes.ok, true);
  const listAfterDel = await sendUnixIpc(sockPath, { command: 'account_list' });
  assert.equal(listAfterDel.ok, true);
  assert.equal(listAfterDel.accounts.some(a => a.id === accId), false);

  // 1A-10: usage_events custom + snapshotId 允许省略 startDate/endDate，而无 snapshotId 仍校验日期
  const noDatesNoSnap = await sendUnixIpc(sockPath, { command: 'usage_events', period: 'custom' });
  assert.equal(noDatesNoSnap.ok, false);
  const withSnapNoDates = await sendUnixIpc(sockPath, {
    command: 'usage_events',
    period: 'custom',
    snapshotId: 'non-existent-snap-id',
  });
  assert.equal(withSnapNoDates.ok, false);
  assert.equal(/startDate|endDate/i.test(String(withSnapNoDates.error ?? '')), false, '传入 snapshotId 时不应在 main.ts 因缺少 startDate 拦截');

  // 1A-03: IPC stop 必须在释放 backend.lock 和清理 control.sock 之后才返回 ok: true
  const child1Exit = waitForExit(child1);
  const stopRes = await sendUnixIpc(sockPath, { command: 'stop' });
  assert.equal(stopRes.ok, true);
  // 同一微任务立刻抢 0ms 超时锁，证明锁已在 reply 之前释放
  const immediateLease = await acquireProcessLease(lockPath, 0);
  await immediateLease.release();

  await child1Exit;

  // 紧接着立刻重启新实例，断言零 lock.busy 立即就绪
  child2 = spawnBackend();
  await waitForSocket(sockPath);
  const child2Exit = waitForExit(child2);
  const stopRes2 = await sendUnixIpc(sockPath, { command: 'stop' });
  assert.equal(stopRes2.ok, true);
  await child2Exit;
});
