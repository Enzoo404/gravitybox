import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveClientIpcTarget } from '../dist/platform/index.js';
import { sanitizeErrorMessage } from '../dist/ipc/utils.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { UsageStatsManager } from '../dist/usage.js';
import { computeInsightsReport } from '../dist/usage-insights.js';
import { getActiveLocale, setActiveLocale } from '../dist/i18n.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { stopBackendChild } from './helpers/ipc.mjs';
import { createSandbox } from './helpers/sandbox.mjs';
import { createTestLedger } from './helpers/ledger.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Raw socket round-trip: the caller decides how the request is sliced. */
async function exchange(directory, chunks, { timeout = 5000 } = {}) {
  const target = await resolveClientIpcTarget(directory);
  if (!target) throw new Error('IPC 端点未就绪');
  let wireChunks = chunks;
  if (target.authToken && chunks.every(c => typeof c === 'string')) {
    const joined = chunks.join('');
    if (joined.endsWith('\n')) {
      try {
        const parsed = JSON.parse(joined.slice(0, -1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.authToken === undefined) {
          const withAuth = JSON.stringify({ ...parsed, authToken: target.authToken }) + '\n';
          wireChunks = chunks.length > 1 ? [withAuth.slice(0, 9), withAuth.slice(9)] : [withAuth];
        }
      } catch {}
    }
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(target.endpoint);
    let value = '';
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('IPC 超时')), timeout);
    timer.unref?.();
    socket.on('connect', async () => {
      for (const chunk of wireChunks) {
        if (socket.destroyed || settled) return;
        socket.write(chunk);
        await sleep(60);
      }
    });
    socket.on('data', chunk => {
      value += chunk;
      if (value.includes('\n')) finish();
    });
    socket.on('error', finish);
    socket.on('close', () => {
      if (value.includes('\n')) finish();
      else finish(new Error('IPC 连接提前关闭'));
    });
  });
}

/** B07-07: Waits until the server closes the connection so delayed duplicate replies cannot hide behind early socket destruction. */
async function exchangeUntilClose(endpointOrDir, chunks, { timeout = 5000, rawEndpoint = false } = {}) {
  let endpoint = endpointOrDir;
  let wireChunks = chunks;
  if (!rawEndpoint) {
    const target = await resolveClientIpcTarget(endpointOrDir);
    if (!target) throw new Error('IPC 端点未就绪');
    endpoint = target.endpoint;
    if (target.authToken && chunks.every(c => typeof c === 'string')) {
      const joined = chunks.join('');
      if (joined.endsWith('\n')) {
        try {
          const parsed = JSON.parse(joined.slice(0, -1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.authToken === undefined) {
            const withAuth = JSON.stringify({ ...parsed, authToken: target.authToken }) + '\n';
            wireChunks = chunks.length > 1 ? [withAuth.slice(0, 9), withAuth.slice(9)] : [withAuth];
          }
        } catch {}
      }
    }
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let value = '';
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => done(new Error('IPC EOF 超时')), timeout);
    timer.unref?.();
    socket.on('connect', async () => {
      for (const chunk of wireChunks) {
        socket.write(chunk);
        await sleep(60);
      }
    });
    socket.on('data', chunk => {
      value += chunk.toString('utf8');
    });
    socket.on('end', () => done());
    socket.on('close', () => done());
    socket.on('error', done);
  });
}

async function startBackend() {
  const directory = await mkdtemp(join(tmpdir(), 'gb-ipc-hard-'));
  await mkdir(join(directory, '词典'));
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../dist/main.js', import.meta.url)),
    '--state-dir', directory, '--app', '/nonexistent', '--profile', join(directory, 'nonexistent-profile'),
    '--gemini-dir', join(directory, 'gemini'),
    '--home-dir',directory,'--app-support-dir',directory,
  ], { stdio: ['ignore', 'ignore', 'pipe'],env:{...process.env,GRAVITYBOX_PROBE_LS:'false'} });
  let errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  return {
    directory,
    child,
    errors: () => errors,
    cleanup: async () => {
      await stopBackendChild(child);
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function waitForStatus(directory) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const reply = JSON.parse((await exchange(directory, [JSON.stringify({ command: 'status', includeTasks: false }) + '\n'])).split('\n')[0]);
      if (reply.ok) return reply;
    } catch {}
    await sleep(60);
  }
  throw new Error('后台未在时限内启动');
}

test('IPC：半包分片等待服务端正常结束后仍严格只有一条回复（B07-07 含双回包对照）', async (t) => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    const payload = JSON.stringify({ command: 'status', includeTasks: false }) + '\n';
    const raw = await exchangeUntilClose(backend.directory, [payload.slice(0, 9), payload.slice(9)]);
    const lines = raw.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `一条分片请求只允许一条回复，实收 ${lines.length} 条`);
    assert.equal(JSON.parse(lines[0]).ok, true);
  } finally {
    await backend.cleanup();
  }

  // 对照验证：若服务端在第二帧延迟再发一行，exchangeUntilClose 必须真实检出 2 行
  const tmpSockDir = await mkdtemp(join(tmpdir(), 'gb-ipc-dup-'));
  let dupServer = null;
  t.after(async () => {
    if (dupServer) await new Promise(resolve => dupServer.close(() => resolve()));
    await rm(tmpSockDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const dupEndpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\gb-dup-test-${process.pid}-${Date.now()}`
    : join(tmpSockDir, 'dup.sock');
  dupServer = createServer(sock => {
    sock.once('data', () => {
      sock.write('{"ok":true,"seq":1}\n');
      setTimeout(() => {
        sock.write('{"ok":true,"seq":2}\n');
        sock.end();
      }, 40);
    });
  });
  await new Promise((resolve, reject) => {
    dupServer.once('error', reject);
    dupServer.listen(dupEndpoint, resolve);
  });
  const dupRaw = await exchangeUntilClose(dupEndpoint, ['{"command":"ping"}\n'], { rawEndpoint: true });
  assert.equal(dupRaw.split('\n').filter(Boolean).length, 2, '对照读取器必须能捕获延迟发出的第二条回复');
});

test('IPC：超过 4MB 的请求收到明确拒绝而不是静默断连', async () => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    // 无换行的超限请求体：旧实现直接 destroy()，客户端只能等到超时。
    const raw = await exchange(backend.directory, [Buffer.alloc(4_200_000, 0x61)], { timeout: 10_000 });
    const reply = JSON.parse(raw.split('\n')[0]);
    assert.equal(reply.ok, false);
    assert.match(reply.error, /请求过大/);
  } finally { await backend.cleanup(); }
});

test('IPC：并发请求各自收到自己的回复', async () => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    const [a, b] = await Promise.all([
      exchange(backend.directory, [JSON.stringify({ command: 'status', includeTasks: false }) + '\n']),
      exchange(backend.directory, [JSON.stringify({ command: 'task_list' }) + '\n']),
    ]);
    assert.equal(JSON.parse(a.split('\n')[0]).ok, true);
    const second = JSON.parse(b.split('\n')[0]);
    assert.equal(second.ok, true);
    assert.ok(Array.isArray(second.tasks));
  } finally { await backend.cleanup(); }
});

test('IPC v2：requestId与幂等业务载荷分离，响应透传且重放一致', async () => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    const req1 = { requestId: 'test-req-001', idempotencyKey: 'idem-key-abc', command: 'status', includeTasks: false };
    const raw1 = await exchange(backend.directory, [JSON.stringify(req1) + '\n']);
    const rep1 = JSON.parse(raw1.split('\n')[0]);
    assert.equal(rep1.ok, true);
    assert.equal(rep1.requestId, 'test-req-001', '必须在响应中原样透传请求 id');

    // 发起带有相同幂等键的第二次请求
    const req2 = { requestId: 'test-req-002', idempotencyKey: 'idem-key-abc', command: 'status', includeTasks: false };
    const raw2 = await exchange(backend.directory, [JSON.stringify(req2) + '\n']);
    const rep2 = JSON.parse(raw2.split('\n')[0]);
    assert.equal(rep2.ok, true);
    assert.equal(rep2.taskRevision, rep1.taskRevision, '幂等请求必须返回一致的响应数据');
  } finally { await backend.cleanup(); }
});

test('IPC v2：只读命令 dashboard_summary 支持立即应答且异常信息脱敏', async () => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    const raw = await exchange(backend.directory, [JSON.stringify({ id: 'dash-01', command: 'dashboard_summary' }) + '\n']);
    const rep = JSON.parse(raw.split('\n')[0]);
    assert.equal(rep.ok, true);
    assert.equal(rep.id, 'dash-01');
    assert.ok(rep.accounts);

    // 测试错误脱敏：不仅校验非法 ID 被拒，更校验确实携带物理路径/凭据的异常经过脱敏函数与 IPC 回包彻底擦除（B07-09）
    const badRaw = await exchange(backend.directory, [JSON.stringify({ command: 'account_upsert', data: { id: '/Users/private/bad' } }) + '\n']);
    const badRep = JSON.parse(badRaw.split('\n')[0]);
    assert.equal(badRep.ok, false);
    assert.ok(!badRep.error.includes('/Users/private'), '异常文案中不得泄漏系统物理路径');

    const rawSensitiveErr = new Error(
      'ENOENT:\n  open /Users/demo/Library/Application Support/secret.json, (C:\\Users\\demo\\AppData\\token.json) failed for alice@example.invalid Authorization: Bearer ya29.synthetic-secret-token',
    );
    const sanitized = sanitizeErrorMessage(rawSensitiveErr);
    assert.ok(sanitized.length > 0 && sanitized.includes('ENOENT:'), '脱敏后仍应保留可诊断的错误类别');
    assert.ok(!sanitized.includes('/Users/demo'), 'sanitizeErrorMessage 必须擦除 POSIX 用户目录路径');
    assert.ok(!sanitized.includes('C:\\Users\\demo'), 'sanitizeErrorMessage 必须擦除 Windows 用户目录路径');
    assert.ok(!sanitized.includes('alice@example.invalid'), 'sanitizeErrorMessage 必须擦除裸邮箱地址');
    assert.ok(sanitized.includes('[REDACTED_EMAIL]'), 'sanitizeErrorMessage 应使用统一邮箱占位符');
    assert.ok(!sanitized.includes('ya29.synthetic-secret-token'), 'sanitizeErrorMessage 必须擦除 Bearer Token');
    assert.ok(!/\n/.test(sanitized) && !/\s{2,}/.test(sanitized), 'sanitizeErrorMessage 必须归一化换行与多余空白');
    assert.ok(sanitized.includes(', (') && sanitized.includes(') failed'), 'sanitizeErrorMessage 路径脱敏不得吞掉尾部标点');

    // 通过真实文件系统异常（ENOTDIR，Node 错误原文明确含输入路径）验证 IPC catch 链路的端到端脱敏
    const exportFailRaw = await exchange(backend.directory, [
      JSON.stringify({
        command: 'account_export_backup',
        confirmed: true,
        path: join(backend.directory, 'config.json', 'Users', 'demo', 'out.json'),
      }) + '\n',
    ]);
    const exportFailRep = JSON.parse(exportFailRaw.split('\n')[0]);
    assert.equal(exportFailRep.ok, false);
    assert.ok(typeof exportFailRep.error === 'string' && exportFailRep.error.length > 0);
    assert.ok(!exportFailRep.error.includes('/Users/demo'), '真实异常 IPC 回包不得回显私有目录路径');
    assert.ok(!exportFailRep.error.includes(backend.directory), '真实异常 IPC 回包不得回显后端状态目录绝对路径');
  } finally { await backend.cleanup(); }
});

test('幂等键绑定业务账号，传输 requestId 不参与业务指纹，且同键重放底层仅写入一次（B07-06）', async () => {
  const backend = await startBackend();
  try {
    await waitForStatus(backend.directory);
    const payload = {
      command: 'account_upsert',
      data: {
        email: 'idempotent@example.invalid',
        refreshToken: 'synthetic-refresh',
        accessToken: 'synthetic-access',
        expiresIn: 3600,
      },
      idempotencyKey: 'write-once',
    };
    const replies = await Promise.all(
      ['one', 'two'].map(requestId =>
        exchange(backend.directory, [JSON.stringify({ ...payload, requestId }) + '\n']),
      ),
    );
    const values = replies.map(JSON.parse);
    for (const value of values) assert.equal(value.ok, true);
    assert.equal(values[0].account.id, values[1].account.id);
    assert.notEqual(values[0].requestId, values[1].requestId);

    const accountsDir = join(backend.directory, 'accounts');
    const accountJsonFiles = (await readdir(accountsDir)).filter(f => f.endsWith('.json') && f !== 'index.json');
    assert.equal(accountJsonFiles.length, 1);
    const accountFilePath = join(accountsDir, accountJsonFiles[0]);
    const backdated = new Date(Date.now() - 2000);
    await utimes(accountFilePath, backdated, backdated);
    const statBeforeReplay = await stat(accountFilePath, { bigint: true });

    const replayReply = JSON.parse(
      (await exchange(backend.directory, [JSON.stringify({ ...payload, requestId: 'three' }) + '\n'])).split('\n')[0],
    );
    assert.equal(replayReply.ok, true);
    assert.equal(replayReply.requestId, 'three');
    const statAfterReplay = await stat(accountFilePath, { bigint: true });
    assert.equal(statAfterReplay.ino, statBeforeReplay.ino, 'B07-06: 同幂等键重放不得再次替换账号文件 inode');
    assert.equal(statAfterReplay.mtimeNs, statBeforeReplay.mtimeNs, 'B07-06: 同幂等键重放不得改写账号文件 mtime');

    // 对照：不带幂等键的同载荷请求会真实重写账号文件
    const nonIdemPayload = { ...payload };
    delete nonIdemPayload.idempotencyKey;
    const nonIdemReply = JSON.parse(
      (await exchange(backend.directory, [JSON.stringify({ ...nonIdemPayload, requestId: 'four' }) + '\n'])).split('\n')[0],
    );
    assert.equal(nonIdemReply.ok, true);
    const statAfterNonIdem = await stat(accountFilePath, { bigint: true });
    assert.ok(
      statAfterNonIdem.ino !== statBeforeReplay.ino || statAfterNonIdem.mtimeNs !== statBeforeReplay.mtimeNs,
      '对照验证：无幂等键写入应真实更新磁盘文件，证明上述断言具备区分能力',
    );

    const conflict = JSON.parse(
      await exchange(backend.directory, [
        JSON.stringify({
          ...payload,
          data: { ...payload.data, email: 'different@example.invalid' },
        }) + '\n',
      ]),
    );
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /其他请求/);
  } finally {
    await backend.cleanup();
  }
});

describe('IPC 幂等性、取消传播、快照错误码与上下文边界回归', { concurrency: false }, () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  async function fileExists(p) {
    try { await access(p); return true; } catch { return false; }
  }

  test('S10: IdempotencyStore scrubs expired bytes on startup, honors persist:false, and enforces byte limits', async (t) => {
    const { dir } = await createSandbox(t, 'gb-s10-');
    const cachePath = join(dir, 'ipc-idempotency-cache.json');
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        entries: [{ key: 'expired-k', at: Date.now() - 120_000, fingerprint: 'fp1', result: { ok: true, secret: 'stale-bytes' } }],
      }),
      'utf8',
    );
    const store1 = new IdempotencyStore({ persistPath: cachePath, resultTtlMs: 60_000, maxEntryBytes: 512 });
    assert.equal(await fileExists(cachePath), false, 'expired cache file should be unlinked on startup');

    const res1 = store1.reserveWithToken('sensitive-k', 'fp-sens', () => {});
    assert.equal(res1.state, 'owner');
    store1.complete('sensitive-k', { ok: true, authUrl: 'https://accounts.google.com/example' }, res1.token, { persist: false });
    assert.equal(await fileExists(cachePath), false, 'persist:false response must never be written to disk');

    const resBig = store1.reserveWithToken('big-k', 'fp-big', () => {});
    assert.equal(resBig.state, 'owner');
    store1.complete('big-k', { ok: true, blob: 'x'.repeat(2048) }, resBig.token, { persist: true });
    assert.equal(await fileExists(cachePath), false, 'oversized entry should not be persisted');

    const resSmall = store1.reserveWithToken('small-k', 'fp-small', () => {});
    assert.equal(resSmall.state, 'owner');
    store1.complete('small-k', { ok: true, id: 'ok-1' }, resSmall.token, { persist: true });
    assert.equal(await fileExists(cachePath), true);
    const raw = await readFile(cachePath, 'utf8');
    const persisted = JSON.parse(raw);
    assert.match(raw, /ok-1/);
    assert.equal('sensitive-k' in persisted, false);
    assert.equal(Object.values(persisted).some(entry => Boolean(entry?.response?.authUrl)), false);
  });

  test('12-01: IdempotencyStore 超时后旧请求完成或失败不得污染新重试条目与等待者', async () => {
    const store = new IdempotencyStore({ inFlightTimeoutMs: 40, maxInFlightHoldMs: 60, resultTtlMs: 60_000, allowStaleOwnerEviction: true });
    const first = store.reserveWithToken('op-1', 'fp-1', () => {}, { ok: false, error: 'timeout' });
    assert.equal(first.state, 'owner');

    await new Promise(r => setTimeout(r, 70));

    const second = store.reserveWithToken('op-1', 'fp-1', () => {}, { ok: false, error: 'timeout' });
    assert.equal(second.state, 'owner');
    assert.notEqual(second.token, first.token);

    const waiterReplies = [];
    const waiterRes = store.reserveWithToken('op-1', 'fp-1', r => waiterReplies.push(r), { ok: false, error: 'timeout' });
    assert.equal(waiterRes.state, 'waiting');

    assert.equal(store.complete('op-1', { ok: true, from: 'stale-first' }, first.token), false);
    assert.equal(store.fail('op-1', { ok: false, from: 'stale-first' }, first.token), false);
    assert.equal(waiterReplies.length, 0, '新等待者不得收到旧请求的结果');

    assert.equal(store.complete('op-1', { ok: true, from: 'fresh-second' }, second.token), true);
    assert.deepEqual(waiterReplies, [{ ok: true, from: 'fresh-second' }]);
  });

  test('P1-04: IdempotencyStore never evicts unexpired completed results under capacity pressure', () => {
    const store = new IdempotencyStore({ maxEntries: 2, resultTtlMs: 60_000 });
    const r1 = store.reserveWithToken('k1', 'fp1', () => {});
    assert.equal(r1.state, 'owner');
    store.complete('k1', { ok: true, id: 1 }, r1.token);

    const r2 = store.reserveWithToken('k2', 'fp2', () => {});
    assert.equal(r2.state, 'owner');
    store.complete('k2', { ok: true, id: 2 }, r2.token);

    const r3 = store.reserveWithToken('k3', 'fp3', () => {});
    assert.equal(r3.state, 'full');

    let replayed = null;
    const r1Retry = store.reserveWithToken('k1', 'fp1', val => { replayed = val; });
    assert.equal(r1Retry.state, 'waiting');
    assert.deepEqual(replayed, { ok: true, id: 1 });
  });

  test('P1-05: aborted read skips worker queue and shared in-flight read survives single caller abort', async t => {
    const { ledger, dir, sandbox } = await createTestLedger(t, { prefix: 'gb-p105-' });

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(() => ledger.load({ signal: preAborted.signal }), err => err.name === 'AbortError');

    const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
    sandbox.register(async () => { await mgr.shutdown?.(2000); });
    let release = null;
    let resolveEntered = null;
    const entered = new Promise((resolve) => {
      resolveEntered = resolve;
    });
    let workerSignal = null;
    mgr.ledger = {
      queryInsights: async (_opts, control) => {
        workerSignal = control?.signal ?? null;
        await new Promise((resolve) => {
          release = resolve;
          resolveEntered?.();
        });
        return computeInsightsReport([], [], { range: '30d', locale: 'en' });
      },
      close: async () => {},
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = mgr.getInsightsSummary({ range: '30d', locale: 'en', signal: c1.signal });
    const p2 = mgr.getInsightsSummary({ range: '30d', locale: 'en', signal: c2.signal });
    await Promise.race([
      entered,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for shared queryInsights to start')), 5000);
        timer.unref?.();
      }),
    ]);
    c1.abort();
    await assert.rejects(() => p1, err => err.name === 'AbortError');
    assert.equal(workerSignal?.aborted, false, 'shared worker request must remain active while caller 2 waits');
    release();
    const res2 = await p2;
    assert.ok(res2.meta);
  });

  test('B06-10: 快照过期返回 errorCode:snapshot_expired 与本地化文案，双端支持自动清除并重载预览', async (t) => {
    const prevLocale = getActiveLocale();
    t.after(() => setActiveLocale(prevLocale));

    const runExpiredQuery = async (locale, kind) => {
      setActiveLocale(locale);
      let replyPayload = null;
      const handled = await handleInsightsReadCommand(
        'insights_poster_svg',
        {
          command: 'insights_poster_svg',
          kind,
          ...(kind === 'card' ? { cardId: 'compute_value', range: '30d' } : { year: 2026 }),
          snapshotId: 'ann_nonexistent_1234',
        },
        (payload) => {
          replyPayload = payload;
        },
        {
          usageManager: {
            resolveInsightsSnapshot: () => null,
            resolveAnnualSnapshot: () => null,
          },
        },
      );
      assert.equal(handled, true);
      return replyPayload;
    };

    const zhAnnual = await runExpiredQuery('zh-Hans', 'annual_long');
    assert.equal(zhAnnual.ok, false);
    assert.equal(zhAnnual.errorCode, 'snapshot_expired');
    assert.match(zhAnnual.error, /快照已失效/);

    const enCard = await runExpiredQuery('en', 'card');
    assert.equal(enCard.ok, false);
    assert.equal(enCard.errorCode, 'snapshot_expired');
    assert.match(enCard.error, /Preview snapshot expired/i);

    const swiftBackendSrc = await readFile(join(repoRoot, 'native/Backend.swift'), 'utf8');
    assert.match(swiftBackendSrc, /let errorCode: String\?/);
    const swiftAnnualSrc = (
      await Promise.all([
        readFile(join(repoRoot, 'native/AnnualReportSheet.swift'), 'utf8'),
        readFile(join(repoRoot, 'native/Sheets/AnnualReportActions1.swift'), 'utf8'),
        readFile(join(repoRoot, 'native/Sheets/AnnualReportActions2.swift'), 'utf8'),
      ])
    ).join('\n');
    assert.match(swiftAnnualSrc, /errorCode == "snapshot_expired"/);
    const winAnnualSrc = await readFile(join(repoRoot, 'windows/app/src/sheets/AnnualReportModal.tsx'), 'utf8');
    assert.match(winAnnualSrc, /errorCode === 'snapshot_expired'/);
  });

  test('ipc-idempotency: 持久化原子写入且拒绝覆写软链目标', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'gb-idem-batch1-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

    const normalPath = join(root, 'nested', 'idempotency.json');
    const store = new IdempotencyStore({ persistPath: normalPath, ttlMs: 60_000 });
    const r = store.reserveWithToken('key-1', 'fp-1', () => {});
    assert.equal(r.state, 'owner');
    assert.equal(store.complete('key-1', { ok: true, cleared: 3 }, r.token, { persist: true }), true);
    assert.equal(existsSync(normalPath), true);

    const reloaded = new IdempotencyStore({ persistPath: normalPath, ttlMs: 60_000 });
    let replayed = null;
    const r2 = reloaded.reserveWithToken('key-1', 'fp-1', (res) => { replayed = res; });
    assert.equal(r2.state, 'waiting');
    assert.deepEqual(replayed, { ok: true, cleared: 3 });

    if (process.platform !== 'win32') {
      const victim = join(root, 'victim.txt');
      const linkPath = join(root, 'link-idem.json');
      writeFileSync(victim, 'DO_NOT_OVERWRITE', 'utf8');
      symlinkSync(victim, linkPath);
      const symStore = new IdempotencyStore({ persistPath: linkPath, ttlMs: 60_000 });
      const rs = symStore.reserveWithToken('key-sym', 'fp-sym', () => {});
      assert.equal(symStore.complete('key-sym', { ok: true }, rs.token, { persist: true }), true);
      assert.equal(readFileSync(victim, 'utf8'), 'DO_NOT_OVERWRITE');
    }
  });

  test('ipc/context: WriteCommandOutcome 收口至 context.ts，消除兄弟写 handler 横向依赖及死字段', () => {
    const readSrc = (rel) => readFileSync(join(repoRoot, rel), 'utf8');
    const ctxSrc = readSrc('src/ipc/context.ts');
    assert.match(ctxSrc, /export type WriteCommandOutcome\s*=/);
    assert.doesNotMatch(ctxSrc, /\bgetBackendLease\b/);
    assert.doesNotMatch(ctxSrc, /\bisStopping\b/);

    for (const rel of [
      'src/ipc/handlers/write-usage.ts',
      'src/ipc/handlers/write-system.ts',
      'src/ipc/router.ts',
    ]) {
      assert.doesNotMatch(readSrc(rel), /WriteCommandOutcome.*write-accounts\.js/);
    }
  });
});
