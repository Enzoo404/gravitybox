import assert from 'node:assert/strict';
import { lstat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

test('L5: IdempotencyStore 拒绝从符号链接 hydrate 或删除符号链接', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-l5-'));
  t.after(() => rm(root, RM_OPTS));

  const realTarget = join(root, 'victim.json');
  const linkPath = join(root, 'idempotency-link.json');
  await writeFile(
    realTarget,
    JSON.stringify({
      version: 1,
      entries: [
        {
          key: 'injected-key',
          at: Date.now(),
          fingerprint: 'fp-1',
          result: { ok: true, injected: true },
        },
      ],
    }),
  );
  await symlink(realTarget, linkPath);

  const store = new IdempotencyStore({ persistPath: linkPath });
  // 1) 符号链接本身不得被 unlink，且真实文件完好
  const linkStat = await lstat(linkPath);
  assert.equal(linkStat.isSymbolicLink(), true, '符号链接不应被静默删除');
  // 2) 不得从符号链接水合任何条目（必须作为新 owner 而非 replay）
  let replayed = false;
  const reservedState = store.reserve('injected-key', 'fp-1', () => {
    replayed = true;
  });
  assert.equal(reservedState, 'owner', '不得通过符号链接水合幂等缓存');
  assert.equal(replayed, false);
});

test('P1-05: canonicalPayload 限制嵌套深度，不触发栈溢出', async () => {
  const { canonicalPayload } = await import('../dist/ipc-idempotency.js');
  let deep = 1;
  for (let i = 0; i < 200; i++) deep = [deep];
  assert.throws(() => canonicalPayload({ command: 'ping', a: deep }), /nesting depth exceeded/);
});

test('P1-06: IdempotencyStore 在途预约超时唤醒 waiter 后，绝不再为同一幂等键授予第二个 owner', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const store = new IdempotencyStore({
    inFlightTimeoutMs: 40,
  });

  const first = store.reserveWithToken('idem-p106', 'fp-1', () => {}, { ok: false, error: 'timeout' });
  assert.equal(first.state, 'owner');

  const waiterReplies = [];
  const waiter = store.reserveWithToken('idem-p106', 'fp-1', (val) => waiterReplies.push(val), {
    ok: false,
    error: 'timeout',
  });
  assert.equal(waiter.state, 'waiting');

  // 虚拟时钟推进超过 inFlightTimeoutMs，原 owner 尚未 complete/fail
  t.mock.timers.tick(90);
  const retryReplies = [];
  const retry = store.reserveWithToken('idem-p106', 'fp-1', (val) => retryReplies.push(val), {
    ok: false,
    error: 'timeout',
  });
  assert.equal(retry.state, 'waiting', '原操作未结束前绝不可授予第二个 owner');
  assert.equal(waiterReplies.length, 1, '已挂起 waiter 应收到超时响应');
  assert.equal(retryReplies.length, 1, '超时后的同键重试应立即收到超时/等待提示而不重复执行');

  // 原 owner 最终完成，后续请求才命中 completed 缓存
  store.complete('idem-p106', { ok: true, done: 1 }, first.token);
  const afterDoneReplies = [];
  const afterDone = store.reserveWithToken('idem-p106', 'fp-1', (val) => afterDoneReplies.push(val), {
    ok: false,
    error: 'timeout',
  });
  assert.equal(afterDone.state, 'waiting');
  assert.deepEqual(afterDoneReplies, [{ ok: true, done: 1 }]);
});
