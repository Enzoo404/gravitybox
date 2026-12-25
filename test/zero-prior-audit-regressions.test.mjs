import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

test('P0-01: hud-scan projectedGenBlobCache 经 postMessage transfer 后二次扫描仍保持完整数据', async () => {
  const { executeHudScan } = await import('../dist/sqlite/hud-scan.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-p0-01-'));
  const dbPath = join(dir, 'conv.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        metadata BLOB,
        data BLOB,
        render_info BLOB,
        step_payload BLOB
      );
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE chat_turn (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    // 构造 > 64KB 的 protobuf gen_metadata 行：顶层保留字段 2 (0x12) + 大填充未知字段 99
    const modelBytes = Buffer.from('gemini-3.8-pro', 'utf8');
    const field2 = Buffer.concat([Buffer.from([0x12, modelBytes.length]), modelBytes]);
    const paddingLen = 70_000;
    const varintLen = [];
    let v = paddingLen;
    while (v >= 0x80) {
      varintLen.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    varintLen.push(v);
    // field 99 wire type 2 => (99 << 3) | 2 = 794 => varint [0x9a, 0x06]
    const field99 = Buffer.concat([Buffer.from([0x9a, 0x06, ...varintLen]), Buffer.alloc(paddingLen, 0x41)]);
    const bigBlob = Buffer.concat([field2, field99]);
    db.prepare('INSERT INTO gen_metadata(idx, data) VALUES(?, ?)').run(0, bigBlob);
    db.close();

    // 第一次扫描 + 模拟 sqlite-worker postMessage transfer 转移所有权
    const out1 = executeHudScan({ dbPath, genMode: 'full', maxGenBytes: 1024 * 1024 });
    assert.equal(out1.result.genBlobs.length, 1);
    assert.ok(out1.result.genBlobs[0].data.byteLength > 0);
    const { port1, port2 } = new MessageChannel();
    port1.postMessage({ res: out1.result }, out1.transfers);
    port1.close();
    port2.close();

    // 第二次扫描命中同一常驻 projectedGenBlobCache：不得因前次 transfer 变成 0 字节僵尸缓存
    const out2 = executeHudScan({ dbPath, genMode: 'full', maxGenBytes: 1024 * 1024 });
    assert.equal(out2.result.genBlobs.length, 1);
    assert.ok(out2.result.genBlobs[0].data.byteLength > 0, '二次扫描命中的缓存数据不得被抽空为 0 字节');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P0-02 & P1-25: invariants 拦截 Windows Rust 宿主调用未注册 IPC 命令与注释隔断的凭据 Debug', async () => {
  const { evaluateSecurityInvariants } = await import('../tools/gate/invariants.mjs');
  const tmp = await mkdtemp(join(tmpdir(), 'gb-audit-inv-'));
  try {
    await mkdir(join(tmp, 'src/ipc'), { recursive: true });
    await mkdir(join(tmp, 'windows/app/src-tauri/src'), { recursive: true });
    await mkdir(join(tmp, 'windows/win-helper/src'), { recursive: true });
    await writeFile(
      join(tmp, 'src/ipc/router.ts'),
      "export const READ_COMMANDS = new Set(['ping', 'status']);\n",
      'utf8',
    );
    await writeFile(
      join(tmp, 'windows/app/src-tauri/src/lib.rs'),
      'fn boot() { let _ = backend.request(serde_json::json!({ "command": "live_status" })); }\n',
      'utf8',
    );
    await writeFile(
      join(tmp, 'windows/win-helper/src/account_misc.rs'),
      '#[derive(Debug)]\n/// doc comment between derive and struct\n#[allow(dead_code)]\npub struct Leak { pub access_token: String }\n',
      'utf8',
    );
    const res = evaluateSecurityInvariants(tmp);
    assert.equal(res.ok, false);
    assert.ok(
      res.findings.some((f) => f.ruleId === 'invariants/ipc-backend-contract' && f.message.includes('live_status')),
      '应拦截 Rust 宿主未注册 IPC 命令 live_status',
    );
    assert.ok(
      res.findings.some((f) => f.ruleId === 'invariants/rust-credential-no-debug' && f.message.includes('Leak')),
      '应拦截非 cred 文件名且被注释/属性隔断的 Rust 凭据 Debug 派生',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-03: smoke-test-win-package.mjs 的 validateIpcSessionRecord 可正常校验会话并无 ReferenceError', async () => {
  const { validateIpcSessionRecord } = await import('../tools/smoke-test-win-package.mjs');
  const stateDir = resolve(tmpdir(), 'gb-win-smoke-state');
  const hash16 = createHash('sha256').update(stateDir.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
  const valid = validateIpcSessionRecord(
    {
      schema: 1,
      pipeName: `\\\\.\\pipe\\gravitybox-${hash16}-0123456789abcdef`,
      authToken: 'a'.repeat(64),
      pid: 4242,
    },
    stateDir,
  );
  assert.ok(valid);
  assert.equal(valid.pid, 4242);
  assert.equal(
    validateIpcSessionRecord(
      {
        schema: 1,
        pipeName: `\\\\.\\pipe\\gravitybox-${hash16}-0123456789abcdef`,
        authToken: 'not-a-hex-token',
        pid: 4242,
      },
      stateDir,
    ),
    null,
  );
});

test('P0-04 & P0-05: Gate 缓存键完备性与 release --skip-build 拦截', async () => {
  const { buildGateRegistry } = await import('../tools/gate/registry.mjs');
  const { runGateCli } = await import('../tools/gate.mjs');
  const gates = new Map(buildGateRegistry().map((g) => [g.id, g]));

  const privacyInputs = await gates.get('privacy').inputs({ profile: 'pr', options: {} });
  assert.ok(privacyInputs.dirs.includes('windows'));
  assert.ok(privacyInputs.dirs.includes('site'));

  const invInputs = await gates.get('invariants').inputs({ profile: 'pr', options: {} });
  assert.ok(invInputs.dirs.includes('src'));

  const archInputs = await gates.get('arch').inputs({ profile: 'pr', options: {} });
  assert.ok(archInputs.dirs.includes('tools'));

  const depInputs = await gates.get('dep-audit').inputs({ profile: 'pr', options: { strict: true } });
  assert.ok(depInputs.files.includes('windows/win-helper/Cargo.lock'));
  assert.equal(depInputs.extra.strict, true);
  assert.match(depInputs.extra.utcDay, /^\d{4}-\d{2}-\d{2}$/);

  await assert.rejects(() => runGateCli(['release', '--skip-build'], ROOT), /release 档禁止使用 --skip-build/);
});

test('P1-01 & P2-01: 代理密码含 /?# 完整脱敏且 sanitizeError 拦截 Google refresh_token 与 /home 路径', async () => {
  const { redactProxyUrl, proxyUrlHasCredentials } = await import('../dist/proxy/url.js');
  const { sanitizeError } = await import('../dist/files.js');
  const { sanitizeErrorMessage } = await import('../dist/errors.js');

  assert.equal(redactProxyUrl('http://alice:sec/ret@127.0.0.1:7890'), 'http://alice:[REDACTED]@127.0.0.1:7890');
  assert.equal(redactProxyUrl('http://secretpass/123@127.0.0.1:7890'), 'http://[REDACTED]@127.0.0.1:7890');
  assert.equal(redactProxyUrl('http://127.0.0.1:7890/path?email=a@example.test'), 'http://127.0.0.1:7890');
  assert.equal(proxyUrlHasCredentials('http://alice:sec/ret@127.0.0.1:7890'), true);

  const errSlash = sanitizeError('connect failed via http://alice:sec/ret@127.0.0.1:7890');
  assert.ok(!errSlash.includes('sec/ret'), `不应泄露密码：${errSlash}`);
  assert.ok(errSlash.includes('[REDACTED_API_KEY]@127.0.0.1:7890'));

  const errRefresh = sanitizeError('oauth err token=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz1234567890');
  assert.ok(!errRefresh.includes('1//0gAbCdEf'), `不应泄露 refresh_token：${errRefresh}`);

  const errHome = sanitizeErrorMessage(new Error('cannot read /home/alice/secret.json'));
  assert.ok(!errHome.includes('/home/alice'), `不应泄露 /home 路径：${errHome}`);
});

test('P1-05: canonicalPayload 限制嵌套深度，不触发栈溢出', async () => {
  const { canonicalPayload } = await import('../dist/ipc-idempotency.js');
  let deep = 1;
  for (let i = 0; i < 200; i++) deep = [deep];
  assert.throws(() => canonicalPayload({ command: 'ping', a: deep }), /nesting depth exceeded/);
});

test('P1-06: guardAccountDeletionWithRollback 拦截 pending 态无 .rollback.json 时的目标账号删除', async () => {
  const { guardAccountDeletionWithRollback } = await import('../dist/accounts/switch-purges.js');
  const { ReentrantMutex } = await import('../dist/mutex.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-p1-06-'));
  try {
    const journalPath = join(dir, 'account-switch-journal-stable.json');
    const rollbackPath = join(dir, 'account-switch-journal-stable.rollback.json');
    const accPath = join(dir, 'accounts', 'acc-target.json');
    await writeFile(
      journalPath,
      JSON.stringify({
        status: 'pending',
        targetAccountId: 'acc-target',
        files: [{ path: accPath }],
      }),
      'utf8',
    );
    await assert.rejects(
      () =>
        guardAccountDeletionWithRollback(
          {
            stateDir: dir,
            getJournalPath: () => journalPath,
            getRollbackPath: () => rollbackPath,
            purgeQueueMutex: new ReentrantMutex(),
            nowMs: () => Date.now(),
            locked: async (op) => op(),
            guardStopped: async () => {},
            reconcileRollback: async () => 'none',
            getAccount: async () => null,
          },
          'acc-target',
        ),
      /回滚|未完成|unfinished|rollback/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-09: finalizeDeferredQuotaAttribution 不清零已归因的完整周期快照', async () => {
  const { computeInsightsReport } = await import('../dist/usage-insights.js');
  const baseTs = Math.floor(Date.parse('2026-12-10T00:00:00Z') / 1000);
  const events = [
    {
      timestamp: baseTs + 600,
      account_id: 'acc-a',
      account_email_lower: 'a@example.com',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      thinking_effort: '',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1500,
      streaming_duration_seconds: null,
      ttft_seconds: null,
      source_id: 's1',
      db_file: 'c1.sqlite',
      trajectory_id: 't1',
      generation_index: 0,
      execution: 'e1',
      account_type: 'consumer',
      usd: 1.25,
      priced: true,
    },
    {
      timestamp: baseTs + 7200,
      account_id: 'acc-b',
      account_email_lower: 'b@example.com',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      thinking_effort: '',
      input_tokens: 2000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 2500,
      streaming_duration_seconds: null,
      ttft_seconds: null,
      source_id: 's2',
      db_file: 'c2.sqlite',
      trajectory_id: 't2',
      generation_index: 0,
      execution: 'e2',
      account_type: 'consumer',
      usd: 2.5,
      priced: true,
    },
  ];
  const snapshots = [
    {
      snapshot_key: 'snap-a',
      account_id: 'acc-a',
      account_email: 'a@example.com',
      account_email_lower: 'a@example.com',
      pool_key: 'claude',
      window_kind: '5h',
      cycle_start_sec: baseTs,
      cycle_reset_sec: baseTs + 3600,
      first_observed_at: baseTs + 100,
      last_observed_at: baseTs + 1200,
      peak_observed_at: baseTs + 1200,
      min_remaining_pct: 50,
      max_used_pct: 50,
      latest_remaining_pct: 50,
      observation_count: 2,
    },
    {
      // 不完整身份快照（缺少 account_id）触发 hasIncompleteIdentitySnapshots = true
      snapshot_key: 'snap-b',
      account_id: '',
      account_email: 'b@example.com',
      account_email_lower: 'b@example.com',
      pool_key: 'claude',
      window_kind: '5h',
      cycle_start_sec: baseTs + 5000,
      cycle_reset_sec: baseTs + 9000,
      first_observed_at: baseTs + 5100,
      last_observed_at: baseTs + 8000,
      peak_observed_at: baseTs + 8000,
      min_remaining_pct: 50,
      max_used_pct: 50,
      latest_remaining_pct: 50,
      observation_count: 2,
    },
  ];
  const report = computeInsightsReport(events, snapshots, {
    period: 'all',
    asOfSeconds: baseTs + 10_000,
    preferredQuotaAccountId: 'acc-a',
  });
  const quotaCard = report.cards.quota_value;
  assert.equal(quotaCard.data.multi_account_isolated, true, 'acc-a 与 acc-b 两个账号的有效周期应全部保留');
  assert.equal(quotaCard.data.observed_account_count, 2, '完整周期 acc-a 不应被 finalizeDeferredQuotaAttribution 清零');
  assert.ok(quotaCard.data.valid_cycle_count >= 1, 'acc-a 至少应有 1 个非零周期点');
});

test('P1-11(F06核实): gemini-2.5-flash 维持 F06 既有本地核价边界契约', async () => {
  const { resolvePricingForTimestamp } = await import('../dist/pricing/temporal-pricing.js');
  const { readFileSync } = await import('node:fs');
  const catalog = JSON.parse(readFileSync(join(ROOT, 'assets/model-catalog.json'), 'utf8'));
  const before = resolvePricingForTimestamp(
    catalog.prices['gemini-2.5-flash'],
    Math.floor(Date.parse('2026-11-01T12:00:00Z') / 1000),
  );
  const after = resolvePricingForTimestamp(
    catalog.prices['gemini-2.5-flash'],
    Math.floor(Date.parse('2026-11-12T12:00:00Z') / 1000),
  );
  assert.equal(before, null);
  assert.ok(after !== null);
  assert.equal(after.input, 0.3);
});

test('P1-17: RemoteBundleVerifier 严格比对本机 /main.js SHA-256 并拒绝未命中远端哈希', async () => {
  const { RemoteBundleVerifier } = await import('../dist/controller/remote-bundle-verify.js');
  const localHash = 'a'.repeat(64);
  const foreignHash = 'b'.repeat(64);
  let cachedSha;
  const verifier = new RemoteBundleVerifier({
    getLocalOrigins: () => ['http://127.0.0.1:19999'],
    getCachedLocalBundleSha: () => cachedSha,
    setCachedLocalBundleSha: (sha) => { cachedSha = sha; },
    fetchLocalSha: async () => localHash,
    fetchRemoteHash: async (_cdp, ctxId) => ({ hash: ctxId === 1 ? localHash : foreignHash, bytes: 1024 }),
  });
  const fakeCdp = { evaluate: async () => ({}) };
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 1), true);
  assert.equal(cachedSha, localHash);
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 2), false);
  verifier.clear();
});

test('P1-23: scope.mjs 识别动态 URL 导入，改动 src/poster/orbit.ts 命中 test/poster-layout.test.mjs', async () => {
  const { resolveImpactedTestFiles } = await import('../tools/gate/scope.mjs');
  const impacted = resolveImpactedTestFiles(ROOT, ['src/poster/orbit.ts']);
  assert.ok(
    impacted.fallbackToAll || impacted.tests.includes('test/poster-layout.test.mjs'),
    `应命中 test/poster-layout.test.mjs，实际：${impacted.tests.join(', ')}`,
  );
});

test('R2-Regression: macOS 进程属主严控 appPath/Contents、工作流显式参数化且隐私门禁拦截 JWT 与 Refresh Token', async () => {
  const { readFileSync } = await import('node:fs');
  const { isOfficialMacPageServiceBinary } = await import('../dist/discovery.js');
  const { scanContentForPrivacy } = await import('../tools/check-privacy.mjs');

  const officialApp = '/Applications/Antigravity.app';
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
      officialApp,
    ),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary('/Applications/Antigravity.app/Contents/Resources/bin/language_server', officialApp),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary('/Applications/Antigravity.app/Contents/MacOS/Antigravity', officialApp),
    true,
  );
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Plugin).app/Contents/MacOS/Antigravity Helper (Plugin)',
      officialApp,
    ),
    false,
  );
  assert.equal(isOfficialMacPageServiceBinary('/tmp/language_server_macos_arm', officialApp), false);
  assert.equal(
    isOfficialMacPageServiceBinary(
      '/Applications/Antigravity - Insiders.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm',
      officialApp,
    ),
    false,
  );

  // 合成高熵 JWT 与 Google OAuth Refresh Token 必须被 check-privacy 捕获（避免字面量污染本文件，使用拼接构造）
  const fakeRefresh = ['1//0', 'gX9kLm2Pq7Rs4Tv8Wz1Yb5Cd6Ef3Gh0Jk9Mn2Pq4'].join('');
  const fakeJwt = [
    'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwiaWF0IjoxNzE2MjM5MDIyfQ',
    'K7mN9pQ2rS5tU8vW1xY4zA7bC0dE3fG6hI9jK2lM5nO',
  ].join('.');
  const refreshIssues = scanContentForPrivacy(`const r = "${fakeRefresh}";\n`, 'src/fake.ts');
  assert.ok(refreshIssues.some((i) => i.detail.includes('Google OAuth Refresh Token')));
  const jwtIssues = scanContentForPrivacy(`const j = "${fakeJwt}";\n`, 'src/fake.ts');
  assert.ok(jwtIssues.some((i) => i.detail.includes('JWT Token')));

  const pkgWinYml = readFileSync(join(ROOT, '.github/workflows/package-windows.yml'), 'utf8');
  assert.doesNotMatch(pkgWinYml, /github\.event_name\s*!=\s*['"]workflow_call['"]/);
  assert.match(pkgWinYml, /inputs\.enable_cache\s*==\s*true/);

  const syncTapYml = readFileSync(join(ROOT, '.github/workflows/sync-homebrew-tap.yml'), 'utf8');
  const syncScoopYml = readFileSync(join(ROOT, '.github/workflows/sync-scoop-bucket.yml'), 'utf8');
  for (const [label, yml] of [
    ['sync-homebrew-tap.yml', syncTapYml],
    ['sync-scoop-bucket.yml', syncScoopYml],
  ]) {
    assert.match(yml, /allow_skip_missing_token/, `${label} 必须显式参数化 allow_skip_missing_token`);
    assert.doesNotMatch(
      yml,
      /github\.event_name.*workflow_dispatch|workflow_dispatch.*github\.event_name/,
      `${label} 不得依赖 github.event_name 判断是否为手动派发（workflow_call 会继承调用方事件名）`,
    );
    assert.match(
      yml,
      /on:\s*\n\s*release:\s*\n\s*types:\s*\[published\]/,
      `${label} 必须监听 release.published 以便 GitHub Releases 页面直接点 Publish release 时自动同步`,
    );
    assert.match(
      yml,
      /github\.event\.release\.draft\s*==\s*false\s*&&\s*github\.event\.release\.prerelease\s*==\s*false/,
      `${label} 在 release 事件下必须拦截 draft 与 prerelease`,
    );
  }
});
