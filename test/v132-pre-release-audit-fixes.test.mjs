import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountsManager } from '../dist/accounts.js';
import { readSafeLocalFile, setWindowsFileOwnerCheckerForTest } from '../dist/account-backup.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { recoverFileSet } from '../dist/files.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { request as sendCliIpcRequest } from '../dist/ipc/client.js';
import { syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { CacheMaintenance } from '../dist/maintenance.js';
import { checkLatestGitHubRelease } from '../dist/release-update-checker.js';
import { Win32HelperError } from '../dist/platform/index.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function makeTempSandbox(t, prefix) {
  const cleanups = [];
  const promise = mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    const dir = await promise;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return promise.then(dir => ({
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  }));
}

// ---------------------------------------------------------------------------
// P0-01: NSIS 安装器目标目录校验与非 GravityBox resources 保护
// ---------------------------------------------------------------------------
test('P0-01: NSIS 安装器必须拦截根目录/重解析点/非空陌生目录并禁止无哨兵递归删除 resources', async () => {
  const nsi = await readFile(join(repoRoot, 'tools/gravitybox-win.nsi'), 'utf8');
  assert.match(nsi, /!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifyInstallDirOnLeave/);
  assert.match(nsi, /Function IsSafeGravityBoxInstallDir/);
  assert.match(nsi, /Function VerifyInstallDirOnLeave/);
  assert.match(nsi, /!macro EnsureSafeInstallDir/);
  assert.match(nsi, /Call IsSafeGravityBoxInstallDir/);
  assert.match(nsi, /GetFileAttributesW/);
  assert.match(nsi, /IntOp \$1 \$0 & 0x400/);
  assert.match(nsi, /StrLen \$0 "\$INSTDIR"/);
  // 禁止仅凭 .gb-install-manifest.txt 放行整个非空目录或删除未知 resources（排除 ; 注释行）
  const fnStart = nsi.indexOf('Function IsSafeGravityBoxInstallDir');
  const fnEnd = nsi.indexOf('FunctionEnd', fnStart);
  const fnCodeLines = nsi
    .slice(fnStart, fnEnd)
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith(';'))
    .join('\n');
  assert.equal(fnCodeLines.includes('.gb-install-manifest.txt'), false, 'IsSafeGravityBoxInstallDir 不得仅凭单一文本标记放行混合目录');
  assert.equal(fnCodeLines.includes('recovery-required.txt'), false, 'IsSafeGravityBoxInstallDir 不得仅凭恢复提示文本放行混合目录');
  // 确认 SecCore 开头即校验目录并释放互斥锁，静默 /S /D=... 同样受保护
  const secCoreIdx = nsi.indexOf('Section "$(SEC_CoreTitle)" SecCore');
  const guardIdx = nsi.indexOf('Call IsSafeGravityBoxInstallDir', secCoreIdx);
  const stageIdx = nsi.indexOf('File /r "${STAGE_DIR}\\*"', secCoreIdx);
  assert.ok(secCoreIdx > 0 && guardIdx > secCoreIdx && guardIdx < stageIdx, 'IsSafeGravityBoxInstallDir 必须在 SecCore 写暂存区前执行');
});

// ---------------------------------------------------------------------------
// P1-01: 批量导入失败时事务回滚，不留孤儿账号文件
// ---------------------------------------------------------------------------
test('P1-01: 批量导入最终索引写入失败时自动回滚，零孤儿账号文件且索引一致', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p101-');
  const stateDir = join(sandbox.dir, 'state');
  const accountsDir = join(stateDir, 'accounts');
  const mgr = new AccountsManager(stateDir);
  await mgr.init();

  const importFile = join(sandbox.dir, 'import.json');
  await writeFile(
    importFile,
    JSON.stringify({
      accounts: [
        {
          email: 'rollback-test@example.invalid',
          name: 'Rollback Tester',
          refresh_token: '1//synthetic-refresh-token-p101-abcdef',
        },
      ],
    }),
    'utf8',
  );

  // 制造 accounts.json 写入失败：把 accounts.json 预先替换为同名目录，使 commitFileSet 在写索引阶段必定失败
  await rm(join(stateDir, 'accounts.json'), { force: true });
  await mkdir(join(stateDir, 'accounts.json'), { recursive: true });

  await assert.rejects(
    () => mgr.importAccountsFromJson(importFile),
    '最终索引写入失败时 importAccountsFromJson 必须抛错',
  );

  // 校验回滚结果：accounts/ 目录下不得残留孤儿账号 JSON 文件
  const remaining = await readdir(accountsDir).catch(() => []);
  assert.deepEqual(remaining, [], `导入失败后不得残留孤儿账号文件，实际残留: ${JSON.stringify(remaining)}`);
});

// ---------------------------------------------------------------------------
// P1-02: 单句柄安全读取 + Windows 属主钩子拒绝
// ---------------------------------------------------------------------------
test('P1-02: readSafeLocalFile 单句柄限长读取、拒软链并执行 Windows 属主校验钩子', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p102-');
  const okFile = join(sandbox.dir, 'ok.json');
  const bigFile = join(sandbox.dir, 'big.json');
  const linkFile = join(sandbox.dir, 'link.json');
  await writeFile(okFile, JSON.stringify({ hello: 'world' }), 'utf8');
  await writeFile(bigFile, 'x'.repeat(2048), 'utf8');
  await symlink(okFile, linkFile);

  const st = await lstat(okFile);
  const buf = await readSafeLocalFile(okFile, 1024, { dev: st.dev, ino: st.ino });
  assert.equal(JSON.parse(buf.toString('utf8')).hello, 'world');

  // 超限拒绝
  await assert.rejects(() => readSafeLocalFile(bigFile, 1024), err => err?.reasonCode === 'file_too_large');
  // 软链拒绝
  await assert.rejects(() => readSafeLocalFile(linkFile, 1024), err => err?.reasonCode === 'unsafe_file');
  // Windows 属主校验钩子返回 false 时拒绝
  setWindowsFileOwnerCheckerForTest(async () => false);
  sandbox.defer(() => setWindowsFileOwnerCheckerForTest(null));
  await assert.rejects(() => readSafeLocalFile(okFile, 1024), err => err?.reasonCode === 'unsafe_file');
});

// ---------------------------------------------------------------------------
// P1-03: agy CLI 同步必须先于切号/回滚完成标记落盘
// ---------------------------------------------------------------------------
test('P1-03: account-switch 必须先完成 CLI 同步/恢复，再写入 complete / rolled-back 终态标记', async () => {
  const switchSrc = await readFile(join(repoRoot, 'src/accounts/switch-service.ts'), 'utf8');
  const finalizeStart = switchSrc.indexOf('const finalizeCommittedSwitch = async');
  assert.ok(finalizeStart > 0);
  const finalizeSlice = switchSrc.slice(finalizeStart, finalizeStart + 3500);
  const cliSyncIdx = finalizeSlice.indexOf('syncExistingCliCredentials(');
  const completeMarkIdx = finalizeSlice.indexOf("status: 'complete'");
  assert.ok(cliSyncIdx > 0 && completeMarkIdx > cliSyncIdx, 'finalizeCommittedSwitch 必须先同步 CLI 再落盘 status: complete');

  const rollbackStart = switchSrc.indexOf('async rollback(');
  assert.ok(rollbackStart > 0);
  const rollbackSlice = switchSrc.slice(rollbackStart);
  const cliRestoreIdx = rollbackSlice.indexOf('restoreCliSnapshots(');
  const rolledBackIdx = rollbackSlice.indexOf('this.completedRollback(journal)');
  const unlinkRollbackIdx = rollbackSlice.indexOf('unlinkWithRetry(this.rollbackPath)');
  assert.ok(
    cliRestoreIdx > 0 && rolledBackIdx > cliRestoreIdx && unlinkRollbackIdx > rolledBackIdx,
    'rollback 必须先恢复 CLI 快照再写 rolled-back 与删回滚日志',
  );
});

// ---------------------------------------------------------------------------
// P1-04: Windows Node CLI 经单句柄认证通道发送 authToken
// ---------------------------------------------------------------------------
test('P1-04: Windows Node CLI 走 sendAuthenticatedPipeRequest 单句柄通道，不走第二次 createConnection', async () => {
  const pipeCalls = [];
  let endpointCalls = 0;
  const fakeSession = {
    schema: 1,
    pipeName: '\\\\.\\pipe\\gravitybox-0123456789abcdef-fedcba9876543210',
    authToken: 'a'.repeat(64),
    pid: 4242,
    createdAt: new Date().toISOString(),
  };

  const reply = await sendCliIpcRequest('status', {
    platform: 'win32',
    stateDir: '/tmp/fake-win-state',
    resolveClientIpcTargetImpl: async (_dir, opts) => {
      assert.equal(opts?.deferPipeVerification, true, 'Windows 单句柄路径应跳过前置独立 verifyPipeServer 连接');
      return {
        endpoint: fakeSession.pipeName,
        authToken: fakeSession.authToken,
        session: fakeSession,
      };
    },
    sendAuthenticatedPipeRequestImpl: async opts => {
      pipeCalls.push(opts);
      return JSON.stringify({ ok: true, mode: 'connected' });
    },
    sendIpcRequestToEndpointImpl: async () => {
      endpointCalls += 1;
      return { ok: false };
    },
  });

  assert.equal(reply.ok, true);
  assert.equal(pipeCalls.length, 1);
  assert.equal(endpointCalls, 0);
  assert.equal(pipeCalls[0].pipeName, fakeSession.pipeName);
  assert.equal(pipeCalls[0].expectedPid, 4242);
  assert.equal(pipeCalls[0].expectedExe, 'node.exe');
  assert.equal(pipeCalls[0].requestPayload.authToken, fakeSession.authToken);

  // PIPE_IDENTITY_MISMATCH 必须映射为 socket_mismatch 拒绝
  await assert.rejects(
    () =>
      sendCliIpcRequest('status', {
        platform: 'win32',
        stateDir: '/tmp/fake-win-state',
        resolveClientIpcTargetImpl: async () => ({
          endpoint: fakeSession.pipeName,
          authToken: fakeSession.authToken,
          session: fakeSession,
        }),
        sendAuthenticatedPipeRequestImpl: async () => {
          throw new Win32HelperError('PIPE_IDENTITY_MISMATCH', 'pid mismatch');
        },
      }),
    /异常|不匹配|mismatch/i,
  );
});

// ---------------------------------------------------------------------------
// P1-05: Rust win-helper 敏感命令行脱敏契约
// ---------------------------------------------------------------------------
test('P1-05: win-helper app_processes / process_tree / ls_inspect 必须脱敏命令行并清零原缓冲', async () => {
  const processRs = [
    await readFile(join(repoRoot, 'windows/win-helper/src/process/redact.rs'), 'utf8'),
    await readFile(join(repoRoot, 'windows/win-helper/src/process/peb.rs'), 'utf8'),
    await readFile(join(repoRoot, 'windows/win-helper/src/process/inspect.rs'), 'utf8'),
  ].join('\n');
  const networkRs = await readFile(join(repoRoot, 'windows/win-helper/src/network.rs'), 'utf8');
  const fsOwnerRs = await readFile(join(repoRoot, 'windows/win-helper/src/fs_owner.rs'), 'utf8');
  const winHelperTs = await readFile(join(repoRoot, 'src/platform/win32-helper.ts'), 'utf8');
  assert.match(processRs, /pub fn redact_sensitive_cmd_line\(/);
  assert.match(processRs, /rest_bytes\s*\.get\(\.\.proxy_flag\.len\(\)\)/);
  assert.match(processRs, /pub struct ZeroizingString/);
  assert.ok((processRs.match(/redact_sensitive_cmd_line\(raw_cmd_line\.as_str\(\)\)/g) ?? []).length >= 2, 'app_processes 与 process_tree 均需调用 redact_sensitive_cmd_line');
  assert.match(networkRs, /redact_sensitive_cmd_line\(raw_cmd_line\.as_str\(\)\)/);
  assert.match(fsOwnerRs, /pub fn read_safe_file\(/);
  assert.match(fsOwnerRs, /verify_ancestors_no_reparse_point/);
  assert.match(winHelperTs, /maxOutputBytes:\s*8 \* 1024 \* 1024 \+ 4_096/);
});

// ---------------------------------------------------------------------------
// P1-06: 幂等键在原操作超时但未完成期间绝不授予第二个 owner
// ---------------------------------------------------------------------------
test('P1-06: IdempotencyStore 在途预约超时唤醒 waiter 后，绝不再为同一幂等键授予第二个 owner', async () => {
  const store = new IdempotencyStore({
    inFlightTimeoutMs: 40,
  });

  const first = store.reserveWithToken('idem-p106', 'fp-1', () => {}, { ok: false, error: 'timeout' });
  assert.equal(first.state, 'owner');

  const waiterReplies = [];
  const waiter = store.reserveWithToken(
    'idem-p106',
    'fp-1',
    val => waiterReplies.push(val),
    { ok: false, error: 'timeout' },
  );
  assert.equal(waiter.state, 'waiting');

  // 真实等待超过 inFlightTimeoutMs，原 owner 尚未 complete/fail
  await new Promise(resolve => setTimeout(resolve, 90));
  const retryReplies = [];
  const retry = store.reserveWithToken(
    'idem-p106',
    'fp-1',
    val => retryReplies.push(val),
    { ok: false, error: 'timeout' },
  );
  assert.equal(retry.state, 'waiting', '原操作未结束前绝不可授予第二个 owner');
  assert.equal(waiterReplies.length, 1, '已挂起 waiter 应收到超时响应');
  assert.equal(retryReplies.length, 1, '超时后的同键重试应立即收到超时/等待提示而不重复执行');

  // 原 owner 最终完成，后续请求才命中 completed 缓存
  store.complete('idem-p106', { ok: true, done: 1 }, first.token);
  const afterDoneReplies = [];
  const afterDone = store.reserveWithToken(
    'idem-p106',
    'fp-1',
    val => afterDoneReplies.push(val),
    { ok: false, error: 'timeout' },
  );
  assert.equal(afterDone.state, 'waiting');
  assert.deepEqual(afterDoneReplies, [{ ok: true, done: 1 }]);
});

// ---------------------------------------------------------------------------
// P1-07: 已取消的 Refresh Token 添加账号任务不得落盘账号
// ---------------------------------------------------------------------------
test('P1-07: addAccountWithRefreshToken 在中止信号触发后不得写入账号文件', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p107-');
  const mgr = new AccountsManager(join(sandbox.dir, 'state'));
  await mgr.init();

  const ac = new AbortController();
  const prevFetch = globalThis.fetch;
  sandbox.defer(() => {
    globalThis.fetch = prevFetch;
  });

  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return new Response(
        JSON.stringify({ access_token: 'ya29.fake', expires_in: 3600, token_type: 'Bearer' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    // 模拟 userinfo 返回的同时任务被取消
    ac.abort(new Error('cancelled'));
    return new Response(
      JSON.stringify({ email: 'cancelled-user@example.invalid', name: 'Cancelled' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  await assert.rejects(
    () =>
      mgr.addAccountWithRefreshToken('1//synthetic-token-p107', {
        signal: ac.signal,
        beforeCommit: () => {
          if (ac.signal.aborted) throw new Error('aborted-before-commit');
        },
      }),
  );

  const list = await mgr.listAccounts();
  assert.equal(list.accounts.length, 0, '已取消任务绝不得将账号落盘');
});

// ---------------------------------------------------------------------------
// P1-08: SSH 上游补齐旧事件时间戳后，强制同步与持久化收据可正确回补
// ---------------------------------------------------------------------------
test('P1-08: SSH 上游补齐旧记录时间戳后，force 同步从待回补偏移重新拉取并持久化 unresolved_ts_offset', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p108-');
  const ledger = new UsageLedger(join(sandbox.dir, 'state'));
  sandbox.defer(() => ledger.close());

  const trajId = 'traj-p108-backfill';
  let resolvedTs = false;
  const requestedOffsets = [];
  const rpcClient = {
    async probeUserAndQuota() {
      return {
        ok: true,
        latencyMs: 5,
        data: {
          email: 'ssh-user@example.invalid',
          name: 'SSH User',
          tier: 'PRO',
          quota: null,
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 5,
        data: [
          {
            cascadeId: trajId,
            trajectoryId: trajId,
            stepCount: 2,
            lastModifiedTime: '2026-12-01T10:00:00Z',
          },
        ],
      };
    },
    async getGeneratorMetadata(_id, startIdx = 0) {
      requestedOffsets.push(startIdx);
      const all = [
        {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 },
          stepIndices: [0],
        },
        {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 },
          stepIndices: [1],
        },
      ];
      return {
        ok: true,
        latencyMs: 5,
        complete: true,
        data: all.slice(startIdx),
      };
    },
    async getTrajectorySteps(_id, startIdx = 0) {
      const steps = [
        { idx: 0, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: resolvedTs ? { createdAt: '2026-12-01T10:00:05Z' } : {} },
        { idx: 1, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-12-01T10:00:10Z' } },
      ];
      return {
        ok: true,
        latencyMs: 5,
        complete: true,
        data: steps.slice(startIdx),
      };
    },
  };

  const target = {
    remoteKey: 'ssh:host-a',
    hostLabel: 'host-a',
    environmentId: 'ssh:host-a',
    rpcClient,
    email: 'ssh-user@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: Date.now(),
  };

  // 第 1 轮：第 0 条事件缺少时间戳，收据应记录 unresolved_ts_offset = 0
  const r1 = await syncRemoteSessionUsage({ target, receipts: {} });
  assert.equal(r1.ok, true);
  assert.equal(r1.receipts.length, 1);
  assert.equal(r1.receipts[0].unresolved_ts_offset, 0, '缺时间戳记录必须记录 unresolved_ts_offset');

  // 验证 UsageLedger 持久化并读回 unresolved_ts_offset（保持 user_version = 2）
  await ledger.save(r1.events, { receipts: r1.receipts });
  const persistedReceipts = await ledger.receipts();
  const savedReceipt = persistedReceipts[r1.receipts[0].source_id];
  assert.equal(savedReceipt?.unresolved_ts_offset, 0, 'sync_receipts 必须持久化 unresolved_ts_offset');

  // 第 2 轮：上游补齐第 0 条时间戳后，强制同步必须回退到偏移 0 回补
  resolvedTs = true;
  requestedOffsets.length = 0;
  const r2 = await syncRemoteSessionUsage({
    target,
    receipts: persistedReceipts,
    force: true,
  });
  assert.equal(r2.ok, true);
  assert.ok(requestedOffsets.includes(0), `force 同步必须回退至待回补偏移 0，实际偏移: ${JSON.stringify(requestedOffsets)}`);
  const backfilledFirst = r2.events.find(e => e.generation_index === 0);
  assert.ok(backfilledFirst && backfilledFirst.timestamp_seconds > 0, '旧事件时间戳必须成功回补');
  assert.equal(r2.receipts[0].unresolved_ts_offset, undefined, '全部补齐后应清除 unresolved_ts_offset');
});

// ---------------------------------------------------------------------------
// P1-10 & P1-11 & P1-12: Windows 轮询世代、三端 config.json.lock、macOS 更新源白名单
// ---------------------------------------------------------------------------
test('P1-10/11/12: 轮询单飞世代、三端 config.json.lock 跨进程锁与 macOS 更新白名单契约', async () => {
  const appCtx = (
    await Promise.all([
      readFile(join(repoRoot, 'windows/app/src/context/AppContext.tsx'), 'utf8'),
      readFile(join(repoRoot, 'windows/app/src/context/useBackendQueries.ts'), 'utf8'),
      readFile(join(repoRoot, 'windows/app/src/context/useAppLifecycle.ts'), 'utf8'),
    ])
  ).join('\n');
  assert.match(appCtx, /statusReqSeqRef/);
  assert.match(appCtx, /dashboardReqSeqRef/);
  assert.match(appCtx, /accountsReqSeqRef/);
  assert.match(appCtx, /let pollGeneration = 0;/);
  assert.match(appCtx, /if \(!active \|\| gen !== pollGeneration\) return;/);

  const bootstrapConfigTs =
    (await readFile(join(repoRoot, 'src/bootstrap/cli-config.ts'), 'utf8')) +
    '\n' +
    (await readFile(join(repoRoot, 'src/bootstrap/localization-runtime.ts'), 'utf8'));
  const swiftCfg = await readFile(join(repoRoot, 'native/Configuration.swift'), 'utf8');
  const rustCfg = await readFile(join(repoRoot, 'windows/app/src-tauri/src/config.rs'), 'utf8');
  assert.ok((bootstrapConfigTs.match(/config\.json\.lock/g) ?? []).length >= 2, 'bootstrap 两处 config.json 写入均需加锁');
  assert.match(swiftCfg, /config\.json\.lock/);
  assert.match(rustCfg, /config\.json\.lock/);

  const macUpd = (
    await Promise.all([
      readFile(join(repoRoot, 'native/AppUpdateManager.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps1.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps2.swift'), 'utf8'),
    ])
  ).join('\n');
  assert.match(macUpd, /isAllowedInitialReleaseAssetURL/);
  assert.match(macUpd, /isAllowedUpdateDownloadURL/);
  assert.match(macUpd, /isAllowedApiURL/);
  assert.match(macUpd, /url\.port == nil \|\| url\.port == 443/);
  assert.match(macUpd, /objects\.githubusercontent\.com/);
});

// ---------------------------------------------------------------------------
// P2-01: 非 .db 清理目标不得附带抓取同名 -wal/-shm/-journal
// ---------------------------------------------------------------------------
test('P2-01: 缓存清理仅对 .db 目标探测 SQLite sidecar，不得误扫普通缓存目录的同名 -wal/-shm', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p201-');
  const profile = join(sandbox.dir, 'profile');
  const trash = join(sandbox.dir, 'trash');
  await mkdir(join(profile, 'Cache'), { recursive: true });
  await mkdir(trash, { recursive: true });
  await writeFile(join(profile, 'Cache', 'blob.bin'), 'cache-data', 'utf8');
  // 在同级放置一个同名 Cache-wal 文件（非 SQLite 数据库）
  const decoyWal = join(profile, 'Cache-wal');
  await writeFile(decoyWal, 'must-not-be-moved', 'utf8');

  const maint = new CacheMaintenance(profile, trash, async () => false, {
    stateDir: join(sandbox.dir, 'state'),
    isBrowserRunning: async () => false,
  });
  const result = await maint.smartClear();
  assert.ok(result.clearedBytes > 0);
  // 确认非 .db 项同名的 Cache-wal 未被误移走
  const decoyText = await readFile(decoyWal, 'utf8');
  assert.equal(decoyText, 'must-not-be-moved');
});

// ---------------------------------------------------------------------------
// P2-02: quotaSnapshotDedupCache 写失败回滚不得覆盖后续并发新观测
// ---------------------------------------------------------------------------
test('P2-02: recordQuotaCycleObservation 落盘失败时仅回滚未被并发更新覆盖的去重项', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p202-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let callIdx = 0;
  let releaseFirst;
  const firstGate = new Promise(r => {
    releaseFirst = r;
  });
  // 替换 ledger.recordQuotaCycleSnapshots：第 1 次延迟后失败，第 2 次立即成功
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    callIdx += 1;
    if (callIdx === 1) {
      await firstGate;
      throw new Error('injected-sqlite-failure');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const baseQuota = pct => ({
    models: [
      {
        model_id: 'claude-sonnet-4-6',
        name: 'claude-sonnet-4-6',
        display_name: 'Claude Sonnet 4.6',
        percentage: pct,
        percentage_known: true,
        reset_time: resetIso,
        quota_source: 'live',
      },
    ],
    quota_groups: [
      {
        group_id: 'group_claude',
        display_name: 'Claude',
        family: 'claude',
        observed_at: nowSec,
        stale: false,
        source: 'live',
        buckets: [
          {
            bucket_id: 'b_claude_5h',
            window: '5h',
            remaining_fraction: pct / 100,
            remaining_fraction_known: true,
            reset_time: resetIso,
            observed_at: nowSec,
            stale: false,
            source: 'live',
          },
        ],
      },
    ],
    last_updated: nowSec,
    quota_source: 'live',
  });

  const p1 = mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(80),
  });
  const p2 = mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(60),
  });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 1);

  // 第 2 次已将缓存更新为 60%；若第 1 次失败错误回滚清除了缓存，第 3 次同样 60% 将无法命中去重而再次写库
  const r3 = await mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(60),
  });
  assert.equal(r3.recorded, 0);
  assert.equal(r3.skipped, 1, '第 1 次失败回滚绝不得抹掉第 2 次并发成功的去重缓存');
});

// ---------------------------------------------------------------------------
// P2-04: checkLatestGitHubRelease 统一 512 KiB 字节上限覆盖直连与注入 fetch
// ---------------------------------------------------------------------------
test('P2-04: checkLatestGitHubRelease 对超 512 KiB 的响应体在读取阶段立即截断拒绝', async () => {
  const oversized = JSON.stringify({
    tag_name: 'v9.9.9',
    body: 'A'.repeat(600 * 1024),
  });
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      const bytes = Buffer.from(oversized, 'utf8');
      for (let off = 0; off < bytes.length; off += 64 * 1024) {
        controller.enqueue(bytes.subarray(off, Math.min(bytes.length, off + 64 * 1024)));
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = await checkLatestGitHubRelease({
    currentVersion: '1.3.2',
    webProbe: false,
    fetchImpl: async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(res.ok, false);
  assert.equal(cancelled, true, '超限响应体必须取消流读取');
});

// ---------------------------------------------------------------------------
// P2-05: 同时提供 --app 与 --profile 时跳过默认官方应用探测
// ---------------------------------------------------------------------------
test('P2-05: src/bootstrap 在显式指定 --app 与 --profile 时跳过 detectInstalledChannels 宿主探测', async () => {
  const cliConfigSrc = await readFile(join(repoRoot, 'src/bootstrap/cli-config.ts'), 'utf8');
  const runtimeServicesSrc = await readFile(join(repoRoot, 'src/bootstrap/runtime-services.ts'), 'utf8');
  assert.match(cliConfigSrc, /const hasExplicitAppAndProfile = Boolean\(explicitAppArg && explicitProfileArg\);/);
  assert.match(runtimeServicesSrc, /const installState = explicitInstallState \?\? detectInstalledChannels\(channel\);/);
});

// ---------------------------------------------------------------------------
// 二审回归测试: P1-01 补偿方向持久化 / R2-P1-01 回滚终态收敛 / R2-P1-04 SSH 分页推进 / R2-P2-01 双失败基线
// ---------------------------------------------------------------------------
test('R2 / P1-01: recoverFileSet 按持久化 phase="rolling-back" 逆向收敛，绝不重做已回滚批次', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p101-');
  const f1 = join(sandbox.dir, 'a.json');
  const f2 = join(sandbox.dir, 'b.json');
  const journalPath = join(sandbox.dir, 'account-import-commit.json');
  await writeFile(f1, '{"v":2}', 'utf8');
  // 模拟补偿阶段已持久化 phase='rolling-back' 但进程在恢复前崩溃
  await writeFile(
    journalPath,
    JSON.stringify({
      schema: 1,
      phase: 'rolling-back',
      changes: [
        { path: f1, before: '{"v":1}', after: '{"v":2}' },
        { path: f2, before: null, after: '{"new":true}' },
      ],
    }),
    'utf8',
  );
  await recoverFileSet(journalPath, [f1, f2]);
  assert.equal(await readFile(f1, 'utf8'), '{"v":1}', '必须按 rolling-back 方向恢复 before');
  await assert.rejects(() => readFile(f2, 'utf8'), { code: 'ENOENT' }, '新建文件必须保持不存在');
  await assert.rejects(() => readFile(journalPath, 'utf8'), { code: 'ENOENT' }, '收敛完成后应清理 journal');
});

test('R2-P1-01: 回滚写出含 cliSyncedPaths/cliWarnings 终态后残留 rollbackPath，重建服务恢复必须收敛而非报 journal_modified', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p101-sw-');
  const stateDir = join(sandbox.dir, 'state');
  const profileDir = join(sandbox.dir, 'profile');
  const accountsDir = join(stateDir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  await mkdir(join(profileDir, 'User', 'globalStorage'), { recursive: true });

  const idxPath = join(stateDir, 'accounts.json');
  await writeFile(idxPath, '{"current_account_id":"acc-old"}', 'utf8');
  const originalJournal = {
    version: 1,
    status: 'complete',
    before: {},
    after: {},
    files: [{ path: idxPath, before: '{"current_account_id":"acc-old"}', after: '{"current_account_id":"acc-new"}' }],
    keychainBefore: null,
    keychainAfter: '',
    at: new Date().toISOString(),
  };
  const completedJournalWithCli = {
    ...originalJournal,
    status: 'rolled-back',
    cliWarnings: ['synthetic-cli-warning'],
  };
  const rollbackRecord = {
    version: 1,
    phase: 'committed',
    databasePath: join(profileDir, 'User', 'globalStorage', 'state.vscdb'),
    hadDatabase: false,
    rowsBefore: {},
    rowsAfter: {},
    files: [{ path: idxPath, before: '{"current_account_id":"acc-new"}', after: '{"current_account_id":"acc-old"}' }],
    keychainBefore: null,
    keychainAfter: null,
    originalJournal,
  };
  const journalFile = join(stateDir, 'account-switch-journal-stable.json');
  const rollbackFile = `${journalFile}.rollback.json`;
  await writeFile(journalFile, JSON.stringify(completedJournalWithCli), 'utf8');
  await writeFile(rollbackFile, JSON.stringify(rollbackRecord), 'utf8');

  const fakeManager = {
    invalidateRuntimeCaches() {},
    runExclusive(fn) { return fn(); },
  };
  const svc = new AccountSwitchService(fakeManager, {
    stateDir,
    profile: profileDir,
    appPath: join(sandbox.dir, 'Fake.app'),
    isRunning: async () => false,
    keychain: {
      async readPassword() { return null; },
      async writePassword() {},
      async deletePassword() {},
    },
  });
  const outcome = await svc.rollback();
  assert.ok(outcome && typeof outcome.message === 'string', '恢复器必须接受自身写出的带 cliWarnings 终态日志并收敛');
  await assert.rejects(() => readFile(rollbackFile, 'utf8'), { code: 'ENOENT' });
});

test('R2-P1-04: 首条记录永久缺时间戳且超过单轮分页预算时，主增量仍稳步推进追平全部后续页', async () => {
  const trajId = 'traj-r2-p104-five';
  const allGens = [0, 1, 2, 3, 4].map(idx => ({
    responseModel: 'claude-sonnet-4-6',
    usage: { inputTokens: 100 * (idx + 1), outputTokens: 20, cacheReadTokens: 0 },
    stepIndices: [idx],
  }));
  const allSteps = [0, 1, 2, 3, 4].map(idx => ({
    idx,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    // index 0 永久缺时间戳，index 1..4 正常
    metadata: idx === 0 ? {} : { createdAt: `2026-12-01T10:00:0${idx}Z` },
  }));

  const seenOffsets = [];
  const rpcClient = {
    async probeUserAndQuota() {
      return { ok: true, latencyMs: 1, data: { email: 'ssh@example.invalid', name: 'SSH', tier: 'PRO', quota: null } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 1,
        data: [{ cascadeId: trajId, trajectoryId: trajId, stepCount: 5, lastModifiedTime: '2026-12-01T10:00:04Z' }],
      };
    },
    async getGeneratorMetadata(_id, startIdx = 0) {
      seenOffsets.push(startIdx);
      const page = allGens.slice(startIdx, startIdx + 2);
      const nextOffset = startIdx + page.length;
      return {
        ok: true,
        latencyMs: 1,
        data: page,
        nextOffset,
        complete: nextOffset >= allGens.length,
        ...(nextOffset < allGens.length ? { partialReason: 'page_limit' } : {}),
      };
    },
    async getTrajectorySteps(_id, startIdx = 0) {
      return { ok: true, latencyMs: 1, complete: true, data: allSteps.slice(startIdx) };
    },
  };
  const target = {
    remoteKey: 'ssh:host-b',
    hostLabel: 'host-b',
    environmentId: 'ssh:host-b',
    rpcClient,
    email: 'ssh@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: 1_764_583_200_000,
  };

  let receipts = {};
  const collectedIndices = new Set();
  for (let round = 0; round < 3; round++) {
    const res = await syncRemoteSessionUsage({
      target,
      receipts,
      nowMs: 1_764_583_200_000 + round * 301_000,
    });
    for (const ev of res.events) collectedIndices.add(ev.generation_index);
    receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  }
  assert.deepEqual(seenOffsets, [0, 2, 4], `3 轮分页偏移必须连续推进 [0, 2, 4]，实际: ${JSON.stringify(seenOffsets)}`);
  assert.deepEqual([...collectedIndices].sort((a, b) => a - b), [0, 1, 2, 3, 4], '全部 5 条事件均须入账');
  const finalReceipt = Object.values(receipts)[0];
  assert.equal(finalReceipt.cursor_offset, 5);
  assert.equal(finalReceipt.incomplete, undefined);
  assert.equal(finalReceipt.unresolved_ts_offset, 0, '追平后仍保留待回补游标供后续有界回补');
});

test('R2-P2-01: 两次并发快照写均失败后，不得将未提交值残留为去重基线', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p201-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let writeCalls = 0;
  let releaseFirst;
  const gate = new Promise(r => { releaseFirst = r; });
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    writeCalls += 1;
    if (writeCalls === 1) {
      await gate;
      throw new Error('fail-1');
    }
    if (writeCalls === 2) {
      throw new Error('fail-2');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const makeQuota = pct => ({
    models: [{ model_id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', percentage: pct, percentage_known: true, reset_time: resetIso, quota_source: 'live' }],
    quota_groups: [{
      group_id: 'group_claude', display_name: 'Claude', family: 'claude', observed_at: nowSec, stale: false, source: 'live',
      buckets: [{ bucket_id: 'b_claude_5h', window: '5h', remaining_fraction: pct / 100, remaining_fraction_known: true, reset_time: resetIso, observed_at: nowSec, stale: false, source: 'live' }],
    }],
    last_updated: nowSec,
    quota_source: 'live',
  });

  const p1 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(80) });
  const p2 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(60) });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 0);

  // 第 3 次观察 80%（与首次失败值相同）绝不可被误去重，必须真正触发第 3 次写库
  const r3 = await mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(80) });
  assert.equal(writeCalls, 3, '两次失败后再次观察 80% 必须重新尝试写库');
  assert.equal(r3.recorded, 1);
});

test('R3-P1-01: recoverFileSet 拒绝非法 schema 与重复目标路径', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r3-p101-');
  const f1 = join(sandbox.dir, 'a.json');
  const journalPath = join(sandbox.dir, 'commit.journal.json');
  await writeFile(f1, 'v0');

  await writeFile(journalPath, JSON.stringify({
    schema: 2,
    phase: 'committing',
    changes: [{ path: f1, before: 'v0', after: 'v1' }],
  }));
  await assert.rejects(() => recoverFileSet(journalPath, [f1]));

  await writeFile(journalPath, JSON.stringify({
    schema: 1,
    phase: 'committing',
    changes: [
      { path: f1, before: 'v0', after: 'v1' },
      { path: f1, before: 'v1', after: 'v2' },
    ],
  }));
  await assert.rejects(() => recoverFileSet(journalPath, [f1]));
});

test('R3-P1-06: 持续活跃会话不断刷新 committed_at 时，跨过 300s 窗口仍能由独立时钟触发时间戳回补', async () => {
  const cascadeId = 'traj-r3-p106-active';
  const baseSec = 1_760_000_000;
  let ts0Ready = false;
  let totalRecords = 2;

  const rpcClient = {
    async probeUserAndQuota() {
      return { ok: true, latencyMs: 1, data: { email: 'ssh@example.invalid', name: 'SSH', tier: 'PRO', quota: null } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 1,
        data: [{
          cascadeId,
          trajectoryId: cascadeId,
          stepCount: totalRecords,
          lastModifiedTime: new Date((baseSec + totalRecords * 60) * 1000).toISOString(),
        }],
      };
    },
    async getGeneratorMetadata(_cid, startIndex = 0) {
      const data = [];
      for (let idx = startIndex; idx < totalRecords; idx++) {
        data.push({
          idx,
          model: 'MODEL_PLACEHOLDER_M26',
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 },
          stepIndices: [idx],
        });
      }
      return { ok: true, latencyMs: 1, data, nextOffset: totalRecords, complete: true };
    },
    async getTrajectorySteps(_cid, startIndex = 0) {
      const data = [];
      for (let idx = startIndex; idx < totalRecords; idx++) {
        data.push({
          idx,
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: idx === 0 && !ts0Ready ? {} : { createdAt: new Date((baseSec + idx * 60) * 1000).toISOString() },
        });
      }
      return { ok: true, latencyMs: 1, data, nextOffset: totalRecords, complete: true };
    },
  };
  const target = {
    remoteKey: 'ssh:r3-p106',
    hostLabel: 'r3-host',
    environmentId: 'ssh:r3-p106',
    rpcClient,
    email: 'ssh@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: baseSec * 1000,
  };

  let receipts = {};
  // 第 1 轮 (t = 0s): 记录 0 无时间戳，记录 1 正常 -> unresolved_ts_offset = 0
  let res = await syncRemoteSessionUsage({
    target,
    receipts,
    nowMs: baseSec * 1000,
  });
  receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  const srcId = Object.keys(receipts)[0];
  assert.equal(receipts[srcId].unresolved_ts_offset, 0);

  // 第 2~5 轮 (t = 60s, 120s, 180s, 240s): 持续每分钟新增 1 条消息且记录 0 时间戳已就绪，committed_at 不断刷新
  ts0Ready = true;
  for (const offsetSec of [60, 120, 180, 240]) {
    totalRecords += 1;
    res = await syncRemoteSessionUsage({
      target,
      receipts,
      nowMs: (baseSec + offsetSec) * 1000,
    });
    receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  }
  assert.equal(receipts[srcId].unresolved_ts_offset, 0, '300s 冷却内保持增量推进');

  // 第 6 轮 (t = 301s): 虽然距上次 committed_at 仅 61s，但独立回补时钟已跨过 300s，必须立即回补并清零 unresolved_ts_offset
  totalRecords += 1;
  res = await syncRemoteSessionUsage({
    target,
    receipts,
    nowMs: (baseSec + 301) * 1000,
  });
  receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  assert.equal(receipts[srcId].unresolved_ts_offset, undefined, '持续活跃会话跨过 300s 后必须通过独立时钟完成回补');
  assert.equal(receipts[srcId].cursor_offset, totalRecords);
});

test('R3-P2-01: 前一次观测写失败、紧接下一次成功时，已提交基线不得继承前一次失败的更低值', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r3-p201-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let writeCalls = 0;
  let releaseFirst;
  const gate = new Promise(r => { releaseFirst = r; });
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    writeCalls += 1;
    if (writeCalls === 1) {
      await gate;
      throw new Error('fail-first');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const makeQuota = (pct, tier) => ({
    models: [{ model_id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', percentage: pct, percentage_known: true, reset_time: resetIso, quota_source: 'live' }],
    quota_groups: [{
      group_id: 'group_claude', display_name: 'Claude', family: 'claude', observed_at: nowSec, stale: false, source: 'live',
      buckets: [{ bucket_id: 'b_claude_5h', window: '5h', remaining_fraction: pct / 100, remaining_fraction_known: true, reset_time: resetIso, observed_at: nowSec, stale: false, source: 'live' }],
    }],
    last_updated: nowSec,
    quota_source: 'live',
    subscription_tier: tier,
  });

  // 第 1 次观测 60.000% 入队并失败；第 2 次观测 60.007% 因档位变化入队并成功
  const p1 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.0, 'PRO') });
  const p2 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.007, 'ULTRA') });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 1);

  // 第 3 次再观测 60.000% (低于已提交的 60.007% 超过 0.005%) 必须触发写库，不得被前一次失败的 60.000% 误去重
  const r3 = await mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.0, 'ULTRA') });
  assert.equal(writeCalls, 3, '已提交缓存不得继承前一次失败的 60.000% 最小值');
  assert.equal(r3.recorded, 1);
});

test('P0-01 (三审收口): NSIS 原子 ?e 捕获 GetLastError 且入口强制校验本地盘符绝对路径', async () => {
  const nsi = await readFile(join(process.cwd(), 'tools', 'gravitybox-win.nsi'), 'utf8');
  assert.match(nsi, /StrCpy \$0 "\$INSTDIR"\r?\n\s*System::Call 'kernel32::GetFileAttributesW\(w r0\) i \.r0 \?e'/, '应通过寄存器安全传参并使用 ?e 同次捕获 GetLastError');
  assert.doesNotMatch(nsi, /GetFileAttributesW\(w "\$INSTDIR"\)/, '不得将 $INSTDIR 直接拼入 System::Call 字符串');
  assert.match(nsi, /StrCpy \$0 "\$INSTDIR" 2 1/, '应校验本地盘符绝对路径前缀 X:\\');
});
