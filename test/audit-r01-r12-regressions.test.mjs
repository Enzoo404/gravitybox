import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('R-03: sanitizePublicModelDisplayName 美化目录小写 slug 与大小写不规范公开展示名', async () => {
  const { sanitizePublicModelDisplayName } = await import('../dist/usage-insights.js');
  assert.equal(sanitizePublicModelDisplayName('gemini-4-argon-trial'), 'Gemini 4 Argon Trial');
  assert.equal(sanitizePublicModelDisplayName('gemini-3.8-flash-n'), 'Gemini 3.8 Flash N');
  assert.equal(sanitizePublicModelDisplayName('gemini-4-carbon-trial'), 'Gemini 4 Carbon Trial');
  assert.equal(sanitizePublicModelDisplayName('gemini pro'), 'Gemini Pro');
  assert.equal(sanitizePublicModelDisplayName('private-secret-codename-xyz'), 'Custom Model');
});

test('R-08: sanitizeError 对含 @ 用户名与密码的代理 URL 绝不泄漏明文凭据', async () => {
  const { sanitizeError } = await import('../dist/files.js');
  const mailUser = sanitizeError('connect failed via http://alice@example.test:SuperSecret@127.0.0.1:8080/path');
  assert.ok(!mailUser.includes('SuperSecret'), `must redact password: ${mailUser}`);
  assert.ok(!mailUser.includes('alice@example.test'), `must redact email username: ${mailUser}`);
  assert.ok(mailUser.includes('@127.0.0.1:8080/path'), `must keep host/path: ${mailUser}`);

  const atPass = sanitizeError('proxy error http://user:p@ssword@127.0.0.1:8080');
  assert.ok(!atPass.includes('ssword'), `must redact password containing @: ${atPass}`);
  assert.ok(!atPass.includes('p@ssword'), `must redact full password: ${atPass}`);
  assert.ok(atPass.includes('user:[REDACTED_API_KEY]@127.0.0.1:8080'), `unexpected format: ${atPass}`);
});

test('R-05: matchMainLogRemotePort 支持 SSH Host 回退按端口匹配且 isAnySupportedBundleHash 支持跨版本哈希', async () => {
  const { matchMainLogRemotePort } = await import('../dist/ssh-context.js');
  const { isAnySupportedBundleHash, listAllSupportedBundleVersions, SUPPORTED_BUNDLES } = await import('../dist/bundle.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-r05-'));
  try {
    const logPath = join(dir, 'main.log');
    const now = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    const nowLocal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
    await writeFile(logPath, `${nowLocal} [info] [SSH] Connected to dev-box at https://127.0.0.1:43210/\n`, 'utf8');
    assert.equal(await matchMainLogRemotePort('43210', 'SSH Host', { logPath, sinceMs: Date.now() - 60_000 }), true);
    assert.equal(await matchMainLogRemotePort('43211', 'SSH Host', { logPath, sinceMs: Date.now() - 60_000 }), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const versions = listAllSupportedBundleVersions();
  assert.ok(versions.length > 0);
  const firstHash = SUPPORTED_BUNDLES.get(versions[0]);
  assert.equal(isAnySupportedBundleHash(firstHash), true);
  assert.equal(isAnySupportedBundleHash('0'.repeat(64)), false);
});

test('R-06: SSH duplicate_page 在 offset>0 时触发 offset=0 重扫以保留新增尾部记录且不标 incomplete', async () => {
  const { syncRemoteSessionUsage, buildRemoteTrajectorySourceId } = await import('../dist/remote-usage-sync.js');
  const nowSec = Math.floor(Date.now() / 1000);
  const remoteSourceId = buildRemoteTrajectorySourceId('traj-dup-1');
  const genOffsets = [];
  const stepOffsets = [];
  const makeRec = (idx) => ({
    model: 'gemini-3-pro-high',
    usage: { inputTokens: 100 + idx, outputTokens: 20 + idx },
    stepIndices: [idx],
    createdAt: new Date((nowSec - 60 + idx) * 1000).toISOString(),
  });
  const fakeRpc = {
    async getUserStatus() {
      return { ok: true, data: { email: 'alice@example.test', subscriptionTier: 'PRO' } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [
          {
            cascadeId: 'cas-dup-1',
            trajectoryId: 'traj-dup-1',
            stepCount: 4,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
          },
        ],
      };
    },
    async getGeneratorMetadata(_cascadeId, offset) {
      genOffsets.push(offset);
      if (offset > 0) {
        return {
          ok: true,
          complete: false,
          partialReason: 'duplicate_page',
          data: [makeRec(0), makeRec(1)],
          nextOffset: offset + 2,
        };
      }
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [makeRec(0), makeRec(1), makeRec(2)],
        nextOffset: 3,
      };
    },
    async getTrajectorySteps(_cascadeId, offset) {
      stepOffsets.push(offset);
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [
          { idx: 0, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 60) * 1000).toISOString() } },
          { idx: 1, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 59) * 1000).toISOString() } },
          { idx: 2, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 58) * 1000).toISOString() } },
        ],
      };
    },
  };
  const res = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'dev-box',
      environmentId: 'ssh:dev-box',
      rpcClient: fakeRpc,
    },
    receipts: {
      [`ssh:dev-box::${remoteSourceId}`]: {
        source_id: remoteSourceId,
        environment_id: 'ssh:dev-box',
        cursor_offset: 2,
        step_offset: 2,
        last_modified_sec: nowSec - 120,
        step_count: 2,
        committed_at: nowSec - 120,
        incomplete: true,
      },
    },
    nowMs: nowSec * 1000,
  });
  assert.deepEqual(genOffsets, [2, 0], 'offset>0 命中 duplicate_page 应触发一次 offset=0 重扫');
  assert.equal(res.events.length, 3, '应完整保留尾部新增第 3 条记录');
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].incomplete, undefined, 'duplicate_page 收口后不应保留 incomplete 造成死循环');
  assert.equal(res.receipts[0].step_count, 4);
});

test('P2-02: isLanguageServerCommandForTarget 拒绝无引号跨参数 .exe 伪造', async () => {
  const { isLanguageServerCommandForTarget } = await import('../dist/application-target.js');
  const target = {
    appPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity',
    dataDirectoryName: 'antigravity',
    channel: 'stable',
  };
  const valid = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe --app_data_dir antigravity';
  const spoofed = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\other-tool --flag language_server_windows_x64.exe --app_data_dir antigravity';
  assert.equal(isLanguageServerCommandForTarget(valid, target), true);
  assert.equal(isLanguageServerCommandForTarget(spoofed, target), false);
});

test('P2-03: createProxyFetch 直连分支遵守 maxResponseBytes 且不覆盖 Request.signal', async () => {
  const { createProxyFetch } = await import('../dist/proxy.js');
  let capturedSignal = null;
  const fakeDirect = async (_input, init) => {
    capturedSignal = init?.signal ?? null;
    return new Response('x'.repeat(2048), {
      status: 200,
      headers: { 'content-length': '2048' },
    });
  };
  const ac = new AbortController();
  const proxyFetch = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', httpUrl: null, httpsUrl: null, exceptions: [] }),
    directFetch: fakeDirect,
    maxResponseBytes: 512,
    timeoutMs: 5000,
  });
  const req = new Request('https://example.test/big', { signal: ac.signal });
  await assert.rejects(() => proxyFetch(req), /exceeds 512 bytes/);
  assert.ok(capturedSignal, '直连请求必须携带合并后的 signal');
  ac.abort(new Error('caller_aborted'));
  assert.equal(capturedSignal.aborted, true, '调用方 Request.signal 触发取消必须透传');
});

test('P2-05: CdpHudBridge 排除带空格 SSH Host 并在驱逐后分配唯一递增脱敏索引', async () => {
  const { CdpHudBridge } = await import('../dist/hud/hud-bridge.js');
  const bridge = new CdpHudBridge({ sendInIsolatedWorld: async () => {} });
  const seen = new Set();
  for (let i = 0; i < 135; i++) {
    const idx = bridge.resolveRemoteMaskIndex({
      hostLabel: 'SSH Host',
      remoteKey: `rk-${i}`,
      origin: `http://127.0.0.1:${30000 + i}`,
    });
    assert.ok(!seen.has(idx), `索引 ${idx} 不得在驱逐后碰撞`);
    seen.add(idx);
  }
  assert.equal(seen.size, 135);
});

test('T3-02: sanitizeError 在紧凑 JSON 与逗号分隔多 URL 中完整脱敏所有代理密码', async () => {
  const { sanitizeError } = await import('../dist/files.js');
  const compactJson = sanitizeError('{"url":"https://api.github.com","proxy":"http://alice:SuperSecret@127.0.0.1:8080"}');
  assert.ok(!compactJson.includes('SuperSecret'), `must redact JSON proxy password: ${compactJson}`);
  assert.ok(compactJson.includes('http://alice:[REDACTED_API_KEY]@127.0.0.1:8080'), compactJson);

  const multiUrl = sanitizeError('http://u1:PASS1@127.0.0.1:8080,http://u2:PASS2@127.0.0.1:8081');
  assert.ok(!multiUrl.includes('PASS1') && !multiUrl.includes('PASS2'), `must redact both passwords: ${multiUrl}`);
  assert.ok(multiUrl.includes('http://u1:[REDACTED_API_KEY]@127.0.0.1:8080,http://u2:[REDACTED_API_KEY]@127.0.0.1:8081'), multiUrl);
});

test('T3-07: sanitizePosterPublicModelLabel 与 getCanonicalTrustedPublicDisplayValue 统一规范美化 slug 与大小写', async () => {
  const { sanitizePosterPublicModelLabel } = await import('../dist/poster/text-layout.js');
  const { getCanonicalTrustedPublicDisplayValue } = await import('../dist/model-catalog.js');
  assert.equal(sanitizePosterPublicModelLabel('gemini-4-argon-trial'), 'Gemini 4 Argon Trial');
  assert.equal(sanitizePosterPublicModelLabel('gemini pro'), 'Gemini Pro');
  assert.equal(getCanonicalTrustedPublicDisplayValue('Gemini 4 Argon Trial'), 'Gemini 4 Argon Trial');
});

test('T3-01: SSH genRes page_limit 不得被 stepsRes duplicate_page 误掩盖为已完成', async () => {
  const { syncRemoteSessionUsage } = await import('../dist/remote-usage-sync.js');
  const nowSec = Math.floor(Date.now() / 1000);
  const fakeRpc = {
    async getUserStatus() {
      return { ok: true, data: { email: 'alice@example.test', subscriptionTier: 'PRO' } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [
          {
            cascadeId: 'cas-page-limit',
            trajectoryId: 'traj-page-limit',
            stepCount: 10,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
          },
        ],
      };
    },
    async getGeneratorMetadata() {
      return {
        ok: true,
        complete: false,
        partialReason: 'page_limit',
        data: [
          {
            model: 'gemini-3-pro-high',
            usage: { inputTokens: 100, outputTokens: 20 },
            stepIndices: [0],
            createdAt: new Date((nowSec - 30) * 1000).toISOString(),
          },
        ],
        nextOffset: 1,
      };
    },
    async getTrajectorySteps() {
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [{ idx: 0, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 30) * 1000).toISOString() } }],
      };
    },
  };
  const res = await syncRemoteSessionUsage({
    target: { hostLabel: 'dev-box', environmentId: 'ssh:dev-box', rpcClient: fakeRpc },
    receipts: {},
    nowMs: nowSec * 1000,
  });
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].incomplete, true, 'genRes page_limit 必须保留 incomplete: true');
  assert.equal(res.receipts[0].step_count, 0, '未完成分页不得提前推进 step_count 水位');
});

test('T3-08: Orbit 引擎修复 NaN 缓存命中、0 节省、23:00–00:00、裸 @ 昵称与 Windows 字体回退', async () => {
  const { buildPosterAuditFixtures } = await import('../tools/poster-audit-fixtures.mjs');
  const { renderAnnualLongPosterSvg, renderAnnualSlidePosterSvg } = await import('../dist/poster/annual-render.js');
  const annual = structuredClone(buildPosterAuditFixtures()['rich-zh']);
  annual.totals.overall_cache_hit_pct = Number.NaN;
  annual.totals.total_cache_saved_usd = 0;
  annual.totals.total_sessions = 1234;
  const rhythmSlide = annual.slides.find((s) => s.id === 'rhythm_and_depth');
  rhythmSlide.data.hourly_requests = Array.from({ length: 24 }, (_, h) => (h === 23 ? 500 : 1));
  annual.night_moment = null;

  const longSvg = renderAnnualLongPosterSvg(annual, { annualStyle: 'orbit', nickname: '@' }).svg;
  assert.doesNotMatch(longSvg, /NaN%|节省 \$0\.00|saved \$0\.00|">@</);
  assert.ok(longSvg.includes('1,234 场对话'), '长卷对话数应格式化千分位');
  assert.ok(longSvg.includes('Segoe UI') && longSvg.includes('Microsoft YaHei'), '应包含 Windows 字体回退');

  const rhythmSvg = renderAnnualSlidePosterSvg(annual, 'rhythm_and_depth', { annualStyle: 'orbit' }).svg;
  assert.ok(rhythmSvg.includes('23:00–00:00'), 'peak=23 应显示 23:00–00:00');
  assert.ok(!rhythmSvg.includes('23:00–24:00'));

  const momentsSvg = renderAnnualSlidePosterSvg(annual, 'memorable_moments', { annualStyle: 'orbit' }).svg;
  assert.ok(!momentsSvg.includes('letter-spacing="-8"'), 'night_moment 缺失回退日期不得套用 letter-spacing="-8"');
});

test('T3-12: createProxyFetch 直连限流包装保留 Response.url 与 Response.redirected', async () => {
  const { createProxyFetch } = await import('../dist/proxy.js');
  const fakeDirect = async () => {
    const base = new Response('ok', { status: 200 });
    Object.defineProperties(base, {
      url: { value: 'https://example.test/final' },
      redirected: { value: true },
    });
    return base;
  };
  const proxyFetch = createProxyFetch({
    resolveProxy: async () => ({ mode: 'off', httpUrl: null, httpsUrl: null, exceptions: [] }),
    directFetch: fakeDirect,
    maxResponseBytes: 1024,
  });
  const resp = await proxyFetch('https://example.test/start');
  assert.equal(resp.url, 'https://example.test/final');
  assert.equal(resp.redirected, true);
  assert.equal(await resp.text(), 'ok');
});
