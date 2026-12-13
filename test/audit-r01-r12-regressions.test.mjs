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
