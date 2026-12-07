import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveKnownLocalAccountPaths } from '../dist/account-backup.js';
import { AccountsManager } from '../dist/accounts.js';

test('account-backup: 自动探测本机常见账号目录、dryRun 预览、边界隔离且零凭据泄露', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-local-scan-import-'));
  try {
    const fakeHome = join(root, 'home');
    const stateDir = join(root, 'state');
    const cockpitRoot = join(fakeHome, '.antigravity_cockpit');
    const cockpitAccountsDir = join(cockpitRoot, 'accounts');
    mkdirSync(cockpitAccountsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(cockpitRoot, 'accounts.json'),
      JSON.stringify({
        accounts: [{ id: 'acc-1', email: 'cockpit-demo@example.test', name: 'Cockpit Demo' }],
        current_account_id: 'acc-1',
      })
    );
    writeFileSync(
      join(cockpitAccountsDir, 'acc-1.json'),
      JSON.stringify({
        id: 'acc-1',
        email: 'cockpit-demo@example.test',
        name: 'Cockpit Demo',
        token: {
          access_token: 'TEST_COCKPIT_ACCESS_PLACEHOLDER',
          refresh_token: 'TEST_COCKPIT_REFRESH_PLACEHOLDER',
          expiry_timestamp: 1800000000,
          email: 'cockpit-demo@example.test',
        },
      })
    );

    const emptyHome = join(root, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    const manager = new AccountsManager(stateDir);

    // 1. 隔离 env={} 确保不受宿主 APPDATA 污染
    const notFound = await manager.importAccountsFromLocalScan(emptyHome, { env: {} });
    assert.equal(notFound.found, false);
    assert.equal(notFound.imported, 0);
    assert.deepEqual(notFound.displayPaths, []);

    // 2. 显式传入空数组 customPaths=[] 不得静默回退到全局自动探测
    const explicitEmpty = await resolveKnownLocalAccountPaths(fakeHome, [], {});
    assert.deepEqual(explicitEmpty.resolvedPaths, []);

    // 3. 传入仅索引 accounts.json 时自动展开同级 accounts/ 子目录
    const viaIndexFile = await resolveKnownLocalAccountPaths(fakeHome, [join(cockpitRoot, 'accounts.json')], {});
    assert.deepEqual(viaIndexFile.resolvedPaths, [cockpitAccountsDir]);
    assert.deepEqual(viaIndexFile.displayPaths, ['~/.antigravity_cockpit/accounts']);

    // 4. 若 accounts.json 本身含真实凭据（非 index-only），即使同级存在 accounts/ 目录也直接导入该文件本身
    const directBackupDir = join(root, 'direct-backup');
    mkdirSync(join(directBackupDir, 'accounts'), { recursive: true });
    const directAccountsJson = join(directBackupDir, 'accounts.json');
    writeFileSync(
      directAccountsJson,
      JSON.stringify({
        accounts: [
          {
            email: 'direct-backup@example.test',
            refresh_token: 'TEST_DIRECT_REFRESH_PLACEHOLDER',
          },
        ],
      })
    );
    const viaDirectFile = await resolveKnownLocalAccountPaths(fakeHome, [directAccountsJson], {});
    assert.deepEqual(viaDirectFile.resolvedPaths, [directAccountsJson]);

    // 5. dryRun=true 只探测不写入账号库
    const dryRes = await manager.importAccountsFromLocalScan(fakeHome, { env: {}, dryRun: true });
    assert.equal(dryRes.found, true);
    assert.deepEqual(dryRes.displayPaths, ['~/.antigravity_cockpit/accounts']);
    assert.equal(dryRes.imported, 0);
    assert.equal((await manager.loadIndex()).accounts.length, 0);

    // 6. 正式导入并校验零凭据泄露
    const importedRes = await manager.importAccountsFromLocalScan(fakeHome, { env: {} });
    assert.equal(importedRes.found, true);
    assert.equal(importedRes.imported, 1);
    assert.equal(importedRes.updated, 0);
    const list = await manager.loadIndex();
    assert.equal(list.accounts.some((a) => a.email === 'cockpit-demo@example.test'), true);
    const rawResp = JSON.stringify(importedRes);
    assert.equal(rawResp.includes('TEST_COCKPIT_REFRESH_PLACEHOLDER'), false);
    assert.equal(rawResp.includes('TEST_COCKPIT_ACCESS_PLACEHOLDER'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
