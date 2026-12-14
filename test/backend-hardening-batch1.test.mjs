import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareAppVersions, parseAppVersionRank } from '../dist/semver.js';
import { sanitizeErrorMessage as sanitizeErrorFromErrors } from '../dist/errors.js';
import { sanitizeErrorMessage as sanitizeErrorFromIpcUtils } from '../dist/ipc/utils.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { resolveScopedSessionKey } from '../dist/usage-insights.js';
import { resolveCanonicalScopedSessionKey } from '../dist/usage-aggregate.js';
import { supportsSshRemoteBridge } from '../dist/ssh-context.js';
import { renderAnnualSlidePosterSvg } from '../dist/poster/annual-render.js';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('semver: parseAppVersionRank 与 compareAppVersions 保持日期戳与 semver 排序语义', () => {
  assert.deepEqual(parseAppVersionRank('2.33.0'), [2, 33, 0]);
  assert.deepEqual(parseAppVersionRank('1.0.20261103010115'), [9999, 1, 0, 20261103010115]);
  assert.equal(parseAppVersionRank('fixture'), null);

  assert.ok(compareAppVersions('2.33.0', '2.32.9') > 0);
  assert.ok(compareAppVersions('2.40.0', '1.0.20261103010115') < 0);
  assert.equal(compareAppVersions('2.33.0', '2.33.0'), 0);
  assert.equal(supportsSshRemoteBridge('2.32.9-rc.1'), false);
  assert.equal(supportsSshRemoteBridge('2.33.0-rc.1'), true);
  assert.equal(supportsSshRemoteBridge('1.0.20261103010115'), true);
});

test('errors: sanitizeErrorMessage 迁出独立模块并在 ipc/utils 兼容再导出', () => {
  assert.equal(sanitizeErrorFromErrors, sanitizeErrorFromIpcUtils);
  const raw = new Error('proxy failed http://alice:SuperSecret@127.0.0.1:8080');
  const out = sanitizeErrorFromErrors(raw);
  assert.ok(!out.includes('SuperSecret'), '必须擦除代理密码');
});

test('ipc-idempotency: 持久化原子写入且拒绝覆写软链目标', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gb-idem-batch1-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  // 1. 正常原子落盘并可重载恢复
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

  // 2. 目标文件为软链时拒绝覆写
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

test('usage-insights: resolveScopedSessionKey 与 resolveCanonicalScopedSessionKey 跨环境语义完全一致', () => {
  const cases = [
    { trajectory_id: 'sess-1', account_id: 'acc-1', env_kind: 'local', env_id: 'local' },
    { trajectory_id: 'sess-1', account_id: 'acc-1', env_kind: undefined, env_id: 'ssh:prod-node-1' },
    { trajectory_id: 'sess-2', account_email_lower: 'dev@example.test', env_kind: 'ssh', env_id: '  ssh:dev-box  ' },
    { trajectory_id: 'sess-3', env_kind: 'ssh', env_id: '' },
    { source_id: 'src-4', db_file: 'conv-4.pb' },
  ];
  for (const ev of cases) {
    assert.equal(
      resolveScopedSessionKey(ev),
      resolveCanonicalScopedSessionKey(ev) || null,
      `mismatch for ${JSON.stringify(ev)}`,
    );
  }
  assert.equal(resolveScopedSessionKey({ env_kind: 'local', env_id: 'local' }), null);
  const sshKey = resolveScopedSessionKey({ trajectory_id: 'sess-1', account_id: 'acc-1', env_id: 'ssh:node-a' });
  assert.ok(sshKey && sshKey.includes('ssh:node-a'), '缺少 env_kind 但带 ssh: 前缀应按 SSH 环境作用域归一化');
});

test('poster/annual-render: Orbit 单页 SVG 输出规范化 rgba() 属性，零残留 rgba(', () => {
  const annual = buildPosterAuditFixtures()['rich-zh'];
  for (const slideId of ['cover', 'year_in_numbers', 'model_journey', 'rhythm_and_depth', 'memorable_moments', 'dev_profile']) {
    const { svg } = renderAnnualSlidePosterSvg(annual, slideId, { annualStyle: 'orbit', theme: 'dark' });
    assert.doesNotMatch(
      svg,
      /\b(?:fill|stroke|stop-color|color)="rgba\(/,
      `Orbit slide ${slideId} 不得在 SVG 属性中残留未规范化的 rgba(...)`,
    );
  }
});

test('batch1 架构与可靠性静态契约：切断层间倒挂、死代码清理与运行时卫生', () => {
  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');

  // 1. 切断 5 处层间倒挂
  assert.doesNotMatch(readSrc('src/ssh-context.ts'), /from\s+['"]\.\/dictionary\.js['"]/);
  assert.doesNotMatch(readSrc('src/release-update-checker.ts'), /from\s+['"]\.\/ipc\/utils\.js['"]/);
  assert.doesNotMatch(readSrc('src/release-update-downloader.ts'), /from\s+['"]\.\/ipc\/utils\.js['"]/);
  assert.doesNotMatch(readSrc('src/upstream/trajectory-mapper.ts'), /from\s+['"]\.\.\/hud\/cortex-status\.js['"]/);
  assert.doesNotMatch(readSrc('src/background-schedulers.ts'), /from\s+['"]\.\/ipc\/context\.js['"]/);

  // 2. 100% 零引用死代码已删除
  assert.equal(existsSync(join(REPO_ROOT, 'src/poster/totems.ts')), false);
  assert.doesNotMatch(readSrc('src/poster/primitives.ts'), /function\s+renderGlassRect\b/);

  // 3. 生产写命令幂等白名单 + 关停取消下载 + sqlite INTERRUPTED 终态
  assert.match(readSrc('src/bootstrap/ipc-server.ts'), /'maintenance_smart_clear'/);
  assert.match(readSrc('src/main.ts'), /defaultReleaseUpdateDownloader\.cancelDownload\(\)/);
  assert.match(readSrc('src/sqlite/summaries-lookup.ts'), /INTERRUPTED/);

  // 4. 运行时 observe-only 焦点监听卸载与后台休眠守卫
  assert.match(readSrc('src/controller/cdp-session-manager.ts'), /__GRAVITYBOX_OBS_FOCUS_DISPOSE__/);
  assert.match(readSrc('runtime/hud-bootstrap.js'), /__GRAVITYBOX_OBS_FOCUS_DISPOSE__/);
  assert.match(readSrc('runtime/hud-bootstrap.js'), /document\.hidden/);
  assert.match(readSrc('runtime/engine.js'), /__GRAVITYBOX_OBS_FOCUS_DISPOSE__/);
});
